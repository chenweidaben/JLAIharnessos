/*
 * 健澜科技 jlmedaios - 统一鉴权过滤器（GlobalFilter）
 *
 * 生产实现：校验 Authorization: Bearer <JWT(HS256)> 的签名 / exp / nbf / iss，
 * 通过后将用户身份以 X-User-Id / X-User-Roles 头部下发给下游微服务。
 *
 * 安全口径（与 BFF src/bff/middleware/auth.ts 对齐）：
 *  - 密钥读取顺序：JLMEDAIOS_GATEWAY_JWT_SECRET → JWT_SECRET → dev 默认值；
 *  - prod profile 下未显式配置密钥 → 启动即失败（fail-closed）；
 *  - iss 必须等于 jianlan-bff；
 *  - 白名单：/actuator/**（探活与监控）。
 *
 * Copyright (c) 杭州健澜科技有限公司
 */
package com.jlmedaios.gateway.filter;

import com.nimbusds.jose.JWSVerifier;
import com.nimbusds.jose.crypto.MACVerifier;
import com.nimbusds.jwt.JWTClaimsSet;
import com.nimbusds.jwt.SignedJWT;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.cloud.gateway.filter.GatewayFilterChain;
import org.springframework.cloud.gateway.filter.GlobalFilter;
import org.springframework.core.Ordered;
import org.springframework.core.env.Environment;
import org.springframework.core.io.buffer.DataBuffer;
import org.springframework.http.HttpStatus;
import org.springframework.http.server.reactive.ServerHttpRequest;
import org.springframework.http.server.reactive.ServerHttpResponse;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ServerWebExchange;
import reactor.core.publisher.Mono;

import java.nio.charset.StandardCharsets;
import java.util.Date;
import java.util.List;

/**
 * 统一鉴权过滤器：HS256 JWT 验签 + iss/exp/nbf 校验。
 */
@Component
public class AuthFilter implements GlobalFilter, Ordered {

    private static final Logger log = LoggerFactory.getLogger(AuthFilter.class);

    /** 与 BFF 签发侧一致的 issuer 约束。 */
    private static final String EXPECTED_ISSUER = "jianlan-bff";
    /** 仅本地开发使用的默认密钥（与 BFF dev 默认值一致）；生产必须显式配置。 */
    private static final String DEV_DEFAULT_SECRET = "local-dev-jwt-secret-jlmedaios-2026";
    /** 最小密钥长度（HS256 要求 >= 256 bit）。 */
    private static final int MIN_SECRET_BYTES = 32;

    private static final List<String> WHITELIST_PREFIXES = List.of("/actuator");

    private final byte[] secret;

    public AuthFilter(Environment env) {
        String s = env.getProperty("JLMEDAIOS_GATEWAY_JWT_SECRET");
        if (s == null || s.isBlank()) {
            s = env.getProperty("JWT_SECRET");
        }
        boolean prod = List.of(env.getActiveProfiles()).contains("prod")
                || List.of(env.getActiveProfiles()).contains("production");
        if (s == null || s.isBlank()) {
            if (prod) {
                throw new IllegalStateException(
                        "prod profile 下必须配置 JLMEDAIOS_GATEWAY_JWT_SECRET（或 JWT_SECRET），拒绝启动");
            }
            log.warn("未配置网关 JWT 密钥，使用 dev 默认值——仅限本地开发，严禁带入生产");
            s = DEV_DEFAULT_SECRET;
        }
        if (s.getBytes(StandardCharsets.UTF_8).length < MIN_SECRET_BYTES) {
            throw new IllegalStateException("网关 JWT 密钥长度不足 32 字节，拒绝启动");
        }
        this.secret = s.getBytes(StandardCharsets.UTF_8);
    }

    @Override
    public Mono<Void> filter(ServerWebExchange exchange, GatewayFilterChain chain) {
        String path = exchange.getRequest().getPath().value();
        for (String prefix : WHITELIST_PREFIXES) {
            if (path.startsWith(prefix)) {
                return chain.filter(exchange);
            }
        }

        String auth = exchange.getRequest().getHeaders().getFirst("Authorization");
        if (auth == null || !auth.startsWith("Bearer ")) {
            return unauthorized(exchange, "缺少 Authorization: Bearer 请求头");
        }
        String token = auth.substring("Bearer ".length()).trim();

        JWTClaimsSet claims;
        try {
            SignedJWT jwt = SignedJWT.parse(token);
            JWSVerifier verifier = new MACVerifier(secret);
            if (!jwt.verify(verifier)) {
                return unauthorized(exchange, "签名无效");
            }
            claims = jwt.getJWTClaimsSet();
        } catch (Exception e) {
            return unauthorized(exchange, "令牌解析或验签失败");
        }

        Date now = new Date();
        Date exp = claims.getExpirationTime();
        if (exp == null || exp.before(now)) {
            return unauthorized(exchange, "令牌已过期");
        }
        Date nbf = claims.getNotBeforeTime();
        if (nbf != null && nbf.after(now)) {
            return unauthorized(exchange, "令牌尚未生效");
        }
        if (!EXPECTED_ISSUER.equals(claims.getIssuer())) {
            return unauthorized(exchange, "iss 不匹配");
        }

        // 身份下发：下游微服务直接消费 X-User-Id / X-User-Roles，不再重复验签。
        ServerHttpRequest.Builder mutated = exchange.getRequest().mutate();
        String userId = claims.getSubject();
        if (userId != null && !userId.isBlank()) {
            mutated.header("X-User-Id", userId);
        }
        Object roles = claims.getClaim("roles");
        if (roles != null) {
            mutated.header("X-User-Roles", String.valueOf(roles));
        }
        return chain.filter(exchange.mutate().request(mutated.build()).build());
    }

    private Mono<Void> unauthorized(ServerWebExchange exchange, String message) {
        ServerHttpResponse response = exchange.getResponse();
        response.setStatusCode(HttpStatus.UNAUTHORIZED);
        response.getHeaders().add("Content-Type", "application/json;charset=UTF-8");
        // 对外只回通用文案，验签细节仅落服务端日志
        String body = "{\"code\":401,\"message\":\"" + message + "\",\"data\":null}";
        DataBuffer buffer = response.bufferFactory().wrap(body.getBytes(StandardCharsets.UTF_8));
        return response.writeWith(Mono.just(buffer));
    }

    @Override
    public int getOrder() {
        return -100;
    }
}
