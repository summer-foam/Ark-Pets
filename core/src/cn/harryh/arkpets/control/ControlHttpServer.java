/** Copyright (c) 2022-2026, Harry Huang
 * At GPL-3.0 License
 */
package cn.harryh.arkpets.control;

import cn.harryh.arkpets.utils.Logger;
import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.fastjson2.JSONReader;
import com.alibaba.fastjson2.JSONWriter;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.file.Path;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Map;
import java.util.concurrent.*;

/** Serves the opt-in, authenticated IPv4 control protocol. */
public final class ControlHttpServer implements AutoCloseable {
    private final HttpServer server;
    private final ExecutorService workers;
    private final ScheduledExecutorService deadlines;
    private final RenderCommandQueue queue;
    private final ExternalControl control;
    private final byte[] authorization;

    private static final Map<String, String> METHODS = Map.of(
            "/info", "GET", "/state", "GET", "/actions", "GET", "/stages", "GET",
            "/action", "POST", "/control/renew", "POST", "/control/release", "POST",
            "/stage", "POST", "/facing", "POST");
    private ControlDiscovery discovery;

    public ControlHttpServer(int port, String token, RenderCommandQueue queue, ExternalControl control) throws IOException {
        this(ControlAddress.LOOPBACK, port, token, queue, control);
    }

    public ControlHttpServer(String host, int port, String token, RenderCommandQueue queue, ExternalControl control) throws IOException {
        if (!ControlAddress.isValidHost(host)) throw new IllegalArgumentException("Invalid IPv4 host");
        if (!ControlAddress.isValidPort(port)) throw new IllegalArgumentException("Invalid port");
        if (token == null || !token.matches("[!-~]{1,512}")) throw new IllegalArgumentException("Invalid token format");
        this.queue = queue;
        this.control = control;
        authorization = ("Bearer " + token).getBytes(StandardCharsets.UTF_8);
        System.getProperties().putIfAbsent("sun.net.httpserver.maxReqTime", "8");
        System.getProperties().putIfAbsent("sun.net.httpserver.maxRspTime", "8");
        System.getProperties().putIfAbsent("sun.net.httpserver.maxReqHeaderSize", "8192");
        server = HttpServer.create(new InetSocketAddress(host, port), 16);
        workers = createWorkers();
        ScheduledThreadPoolExecutor timer = new ScheduledThreadPoolExecutor(1, runnable -> {
            Thread thread = new Thread(runnable, "arkpets-control-deadlines");
            thread.setDaemon(true);
            return thread;
        });
        timer.setRemoveOnCancelPolicy(true);
        deadlines = timer;
        server.setExecutor(workers);
        server.createContext("/", this::handle);
        server.start();
    }

    static ThreadPoolExecutor createWorkers() {
        return new ThreadPoolExecutor(4, 4, 0, TimeUnit.SECONDS, new ArrayBlockingQueue<>(16), runnable -> {
            Thread thread = new Thread(runnable, "arkpets-control-http");
            thread.setDaemon(true);
            return thread;
        }, new ThreadPoolExecutor.AbortPolicy());
    }

    void publish(Path directory, String token) throws IOException {
        var address = server.getAddress().getAddress();
        String host = address.isAnyLocalAddress() ? ControlAddress.LOOPBACK : address.getHostAddress();
        discovery = new ControlDiscovery(directory, control.identity(), host, port(), token);
    }

    public int port() { return server.getAddress().getPort(); }

    private void handle(HttpExchange exchange) throws IOException {
        long requestDeadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        ScheduledFuture<?> timeout = deadlines.schedule(exchange::close, 5, TimeUnit.SECONDS);
        try (exchange) {
            int status = 200;
            Object result;
            try {
                String header = exchange.getRequestHeaders().getFirst("Authorization");
                if (header == null || !MessageDigest.isEqual(authorization, header.getBytes(StandardCharsets.UTF_8)))
                    throw new ExternalControl.Failure(401, "unauthorized", "需要有效的 Bearer token");
                String path = exchange.getRequestURI().getRawPath();
                String method = METHODS.get(path);
                if (method == null) throw new ExternalControl.Failure(404, "not_found", "路径不存在");
                if (!method.equals(exchange.getRequestMethod())) {
                    exchange.getResponseHeaders().set("Allow", method);
                    throw new ExternalControl.Failure(405, "method_not_allowed", "请求方法不受支持");
                }
                if (path.equals("/info")) result = control.identity().fields();
                else if (method.equals("GET")) result = queue.call(() -> switch (path) {
                    case "/state" -> control.state();
                    case "/actions" -> control.actions();
                    default -> control.stages();
                }, 1500, requestDeadline);
                else {
                    JSONObject body = readBody(exchange);
                    result = queue.call(() -> switch (path) {
                        case "/action" -> control.action(text(body, "requestId", true), text(body, "action", true),
                                value(body, "mode", "unsupported_mode"), lease(body), text(body, "leaseId", false),
                                body.containsKey("priority") ? value(body, "priority", "invalid_priority") : "explicit");
                        case "/control/renew" -> control.renew(text(body, "leaseId", true), lease(body));
                        case "/control/release" -> control.release(text(body, "leaseId", true));
                        case "/stage" -> control.changeStage(body.get("stage"), text(body, "leaseId", false));
                        default -> control.changeFacing(body.get("facing"), text(body, "leaseId", false));
                    }, 1500, requestDeadline);
                }
            } catch (ExternalControl.Failure e) {
                status = e.status;
                result = Map.of("error", Map.of("code", e.code, "message", e.getMessage()));
            } catch (RuntimeException e) {
                status = 503;
                result = Map.of("error", Map.of("code", "control_unavailable", "message", "控制服务暂不可用"));
                Logger.warn("Control", "Control request failed");
            }
            byte[] response = JSON.toJSONString(result, JSONWriter.Feature.WriteMapNullValue).getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.sendResponseHeaders(status, response.length);
            exchange.getResponseBody().write(response);
        } finally {
            timeout.cancel(false);
        }
    }

    private static JSONObject readBody(HttpExchange exchange) throws IOException {
        byte[] bytes = exchange.getRequestBody().readNBytes(8193);
        if (bytes.length > 8192) {
            exchange.getResponseHeaders().set("Connection", "close");
            throw new ExternalControl.Failure(413, "payload_too_large", "请求体超过 8192 字节");
        }
        try {
            String input = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString();
            JSONObject body = JSON.parseObject(input, JSONReader.Feature.DisableSingleQuote);
            if (body == null) throw new IllegalArgumentException();
            return body;
        } catch (RuntimeException | CharacterCodingException e) {
            throw new ExternalControl.Failure(400, "invalid_json", "请求体必须为 JSON 对象");
        }
    }

    private static String value(JSONObject body, String field, String code) {
        if (body.get(field) instanceof String value) return value;
        throw new ExternalControl.Failure(400, code, "字段无效：" + field);
    }

    private static String text(JSONObject body, String name, boolean required) {
        Object value = body.get(name);
        if (value == null && !required) return null;
        if (!(value instanceof String text) || text.isBlank() || text.length() > 256)
            throw new ExternalControl.Failure(400, "invalid_request", "缺失或无效的 " + name);
        return text;
    }

    private static int lease(JSONObject body) {
        Object value = body.get("leaseMs");
        if (!(value instanceof Integer number)) throw new ExternalControl.Failure(400, "invalid_lease", "leaseMs 必须为整数");
        return number;
    }

    @Override
    public void close() {
        if (discovery != null) discovery.close();
        server.stop(0);
        queue.close();
        workers.shutdownNow();
        deadlines.shutdownNow();
    }
}
