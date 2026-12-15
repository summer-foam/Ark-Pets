/** Copyright (c) 2022-2026, Harry Huang
 * At GPL-3.0 License
 */
package cn.harryh.arkpets.control;

import cn.harryh.arkpets.ArkConfig;
import cn.harryh.arkpets.telemetry.wal.WalConfigCodec.WalConfigSnapshot;
import com.alibaba.fastjson2.JSON;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.AclEntryType;
import java.nio.file.attribute.AclFileAttributeView;
import java.nio.file.attribute.PosixFileAttributeView;
import java.nio.file.attribute.PosixFilePermissions;
import java.net.http.*;
import java.util.List;
import java.util.Map;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.junit.jupiter.api.Assertions.*;

class ControlHttpServerTest {
    @Test void slowBodyAndRenderQueueShareOneDeadline() throws Exception {
        RenderCommandQueue queue = new RenderCommandQueue();
        ExternalControl control = new ExternalControl(new ExternalControlTest.Pet(), ExternalControlTest.identity());
        try (ControlHttpServer server = new ControlHttpServer(0, "test-token", queue, control);
             Socket socket = new Socket("127.0.0.1", server.port())) {
            socket.setSoTimeout(7000);
            byte[] body = "{\"requestId\":\"slow\",\"action\":\"Idle\",\"mode\":\"hold\",\"leaseMs\":1000}"
                    .getBytes(StandardCharsets.UTF_8);
            var output = socket.getOutputStream();
            output.write(("POST /action HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer test-token\r\n"
                    + "Expect: 100-continue\r\nContent-Length: " + body.length + "\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
            output.flush();
            var input = new java.io.BufferedReader(new java.io.InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8));
            assertTrue(input.readLine().contains("100"));
            while (!input.readLine().isEmpty()) { /* Consumes the interim response headers. */ }
            output.write(body, 0, 1);
            output.flush();
            // Deliberately spends most of the real HTTP budget transmitting the body.
            Thread.sleep(4400);
            output.write(body, 1, body.length - 1);
            output.flush();
            Thread.sleep(900);
            queue.drain();
            assertFalse(control.active(), "An expired HTTP request must never acquire control");
            assertNull(control.state().get("requestId"));
        }
    }

    @Test void httpTimeoutCannotAcquireLeaseLater() throws Exception {
        RenderCommandQueue queue = new RenderCommandQueue();
        ExternalControl control = new ExternalControl(new ExternalControlTest.Pet(), ExternalControlTest.identity());
        try (ControlHttpServer server = new ControlHttpServer(0, "test-token", queue, control)) {
            var response = send(HttpClient.newHttpClient(), "http://127.0.0.1:" + server.port(), "/action",
                    "{\"requestId\":\"late\",\"action\":\"Idle\",\"mode\":\"hold\",\"leaseMs\":1000}", true);
            assertEquals(503, response.statusCode());
            queue.drain();
            assertFalse(control.active());
            assertNull(control.state().get("requestId"));
        }
    }

    @Test void timeoutCancelsQueuedMutation() {
        try (RenderCommandQueue queue = new RenderCommandQueue()) {
            AtomicBoolean executed = new AtomicBoolean();
            assertThrows(ExternalControl.Failure.class, () -> queue.call(() -> executed.getAndSet(true), 10));
            queue.drain();
            assertFalse(executed.get());
        }
    }

    @Test void httpContractAuthValidationAndActualState() throws Exception {
        RenderCommandQueue queue = new RenderCommandQueue();
        ExternalControl control = new ExternalControl(new ExternalControlTest.Pet(), ExternalControlTest.identity());
        ScheduledExecutorService renderer = Executors.newSingleThreadScheduledExecutor();
        try (ControlHttpServer server = new ControlHttpServer(0, "test-token", queue, control)) {
            renderer.scheduleAtFixedRate(() -> { queue.drain(); control.tick(false); }, 0, 5, TimeUnit.MILLISECONDS);
            HttpClient client = HttpClient.newHttpClient();
            String base = "http://127.0.0.1:" + server.port();
            assertEquals(401, send(client, base, "/state", null, false).statusCode());
            var state = send(client, base, "/state", null, true);
            assertEquals(200, state.statusCode());
            assertTrue(JSON.parseObject(state.body()).containsKey("targetAction"));
            assertEquals(404, send(client, base, "/missing", null, true).statusCode());
            assertError(400, "invalid_json", send(client, base, "/action", "{", true));
            assertError(400, "invalid_json", send(client, base, "/action", "[]", true));
            assertError(400, "invalid_json", send(client, base, "/action", "{'leaseMs':1000}", true));
            assertError(413, "payload_too_large", send(client, base, "/action", " ".repeat(8193), true));
            assertError(405, "method_not_allowed", send(client, base, "/action", null, true));
            assertEquals("GET", send(client, base, "/info", "{}", true).headers().firstValue("Allow").orElseThrow());
            assertNull(state.headers().firstValue("Access-Control-Allow-Origin").orElse(null));
            assertEquals("C0", JSON.parseObject(state.body()).getString("stageName"));
            assertError(404, "unknown_stage", send(client, base, "/stage", "{\"stage\":\"missing\"}", true));
            assertError(400, "invalid_facing", send(client, base, "/facing", "{\"facing\":false}", true));
            assertError(400, "invalid_priority", send(client, base, "/action",
                    "{\"requestId\":\"bad\",\"action\":\"Idle\",\"mode\":\"hold\",\"leaseMs\":1000,\"priority\":null}", true));
            assertEquals(400, send(client, base, "/action", "{\"leaseMs\":\"1000\"}", true).statusCode());
            var receipt = send(client, base, "/action", "{\"requestId\":\"http1\",\"action\":\"Interact\",\"mode\":\"once\",\"leaseMs\":30000}", true);
            assertEquals(200, receipt.statusCode());
            String lease = JSON.parseObject(receipt.body()).getString("leaseId");
            assertEquals("Interact", JSON.parseObject(send(client, base, "/state", null, true).body()).getString("currentAction"));
            assertEquals(409, send(client, base, "/control/release", "{\"leaseId\":\"wrong\"}", true).statusCode());
            assertEquals(200, send(client, base, "/control/renew", "{\"leaseId\":\"" + lease + "\",\"leaseMs\":1000}", true).statusCode());
            assertError(409, "lease_conflict", send(client, base, "/facing", "{\"facing\":\"left\"}", true));
            assertEquals("left", JSON.parseObject(send(client, base, "/facing", "{\"facing\":\"left\",\"leaseId\":\"" + lease + "\"}", true).body()).getString("facing"));
            var stages = JSON.parseObject(send(client, base, "/stages", null, true).body());
            assertEquals(2, stages.getJSONArray("stages").size());
            assertEquals(0, stages.getIntValue("currentStage"));
            assertError(409, "lease_conflict", send(client, base, "/stage", "{\"stage\":\"C1\"}", true));
            assertError(409, "lease_conflict", send(client, base, "/stage", "{\"stage\":\"C1\",\"leaseId\":\"foreign\"}", true));
            var changed = JSON.parseObject(send(client, base, "/stage",
                    "{\"stage\":\"C1\",\"leaseId\":\"" + lease + "\"}", true).body());
            assertEquals(1, changed.getIntValue("currentStage"));
            assertEquals("C1", changed.getString("currentStageName"));
            assertEquals(2, changed.getJSONArray("actions").size());
            assertError(409, "lease_conflict", send(client, base, "/control/release", "{\"leaseId\":\"" + lease + "\"}", true));
            assertEquals(0, JSON.parseObject(send(client, base, "/stage", "{\"stage\":0}", true).body()).getIntValue("currentStage"));
            assertEquals("auto", JSON.parseObject(send(client, base, "/state", null, true).body()).getString("mode"));
        } finally {
            renderer.shutdownNow();
        }
    }

    @Test void infoWorksWithoutRenderAndDiscoveryFilesArePrivateAndIsolated(@TempDir Path directory) throws Exception {
        var a = ExternalControlTest.identity();
        var b = ExternalControlTest.identity();
        var firstFile = directory.resolve(a.instanceId() + ".json");
        var secondFile = directory.resolve(b.instanceId() + ".json");
        try (var first = new ControlHttpServer(0, "test-token", new RenderCommandQueue(), new ExternalControl(new ExternalControlTest.Pet(), a));
             var second = new ControlHttpServer(0, "other-token", new RenderCommandQueue(), new ExternalControl(new ExternalControlTest.Pet(), b))) {
            first.publish(directory, "test-token");
            second.publish(directory, "other-token");
            assertNotEquals(first.port(), second.port());
            try (var entries = Files.list(directory)) { assertEquals(2, entries.count()); }
            var info = JSON.parseObject(send(HttpClient.newHttpClient(), "http://127.0.0.1:" + first.port(), "/info", null, true).body());
            assertEquals(2, info.getIntValue("protocolVersion"));
            assertEquals(a.instanceId(), info.getString("instanceId"));
            assertEquals(a.pid(), info.getLongValue("pid"));
            assertEquals(a.processStartMs(), info.getLong("processStartMs"));
            assertEquals("test-model", info.getString("model"));
            assertFalse(info.containsKey("token"));
            var record = JSON.parseObject(Files.readString(secondFile));
            assertEquals("127.0.0.1", record.getString("host"));
            assertEquals(second.port(), record.getIntValue("port"));
            assertEquals(b.instanceId(), record.getString("instanceId"));
            assertTrue(record.containsKey("token"));
            var acl = Files.getFileAttributeView(secondFile, AclFileAttributeView.class);
            if (acl != null) {
                var users = acl.getAcl().stream().filter(entry -> entry.type() == AclEntryType.ALLOW)
                        .map(entry -> entry.principal().getName().toLowerCase(java.util.Locale.ROOT)).distinct().toList();
                assertEquals(1, users.size());
                String user = System.getProperty("user.name").toLowerCase(java.util.Locale.ROOT);
                assertTrue(users.get(0).equals(user) || users.get(0).endsWith("\\" + user));
            } else if (Files.getFileAttributeView(secondFile, PosixFileAttributeView.class) != null) {
                assertEquals(PosixFilePermissions.fromString("rw-------"), Files.getPosixFilePermissions(secondFile));
            }
            second.close();
            assertFalse(Files.exists(secondFile));
            assertTrue(Files.exists(firstFile));
        }
        assertFalse(Files.exists(firstFile));
    }

    @Test void customHostAndFixedPortWithEnvironmentOverrideAndConflictFallback(@TempDir Path directory) throws Exception {
        String host = "127.0.0.2";
        int fixedPort;
        try (ServerSocket reservation = new ServerSocket()) {
            reservation.bind(new InetSocketAddress(host, 0));
            fixedPort = reservation.getLocalPort();
        }
        var first = new ExternalControl(new ExternalControlTest.Pet(), ExternalControlTest.identity());
        var second = new ExternalControl(new ExternalControlTest.Pet(), ExternalControlTest.identity());
        var directoryOverride = Map.of("ARKPETS_CONTROL_DIR", directory.toString(), "ARKPETS_CONTROL_TOKEN", "test-token",
                "ARKPETS_CONTROL_HOST", " " + host + " ", "ARKPETS_CONTROL_PORT", Integer.toString(fixedPort));
        var invalidOverrides = Map.of("ARKPETS_CONTROL_DIR", directory.toString(), "ARKPETS_CONTROL_TOKEN", "test-token",
                "ARKPETS_CONTROL_HOST", "localhost", "ARKPETS_CONTROL_PORT", "65536");
        try (var firstQueue = new RenderCommandQueue(); var secondQueue = new RenderCommandQueue();
             var one = ControlDiscovery.start(firstQueue, first, "127.0.0.1", 0, directoryOverride);
             var two = ControlDiscovery.start(secondQueue, second, host, fixedPort, invalidOverrides)) {
            assertNotNull(one);
            assertNotNull(two);
            assertEquals(fixedPort, one.port());
            assertTrue(two.port() > 0);
            assertNotEquals(fixedPort, two.port());
            var client = HttpClient.newHttpClient();
            var records = List.of(first.identity(), second.identity());
            var ports = List.of(one.port(), two.port());
            for (int i = 0; i < records.size(); i++) {
                String id = records.get(i).instanceId();
                String base = "http://" + host + ":" + ports.get(i);
                var record = JSON.parseObject(Files.readString(directory.resolve(id + ".json")));
                assertEquals(host, record.getString("host"));
                assertEquals(ports.get(i).intValue(), record.getIntValue("port"));
                assertEquals(401, send(client, base, "/info", null, false).statusCode());
                assertEquals(id, JSON.parseObject(send(client, base, "/info", null, true).body()).getString("instanceId"));
            }
        }
    }

    @Test void wildcardPublishesConnectableLoopbackEndpoint(@TempDir Path directory) throws Exception {
        var identity = ExternalControlTest.identity();
        var control = new ExternalControl(new ExternalControlTest.Pet(), identity);
        try (var queue = new RenderCommandQueue();
             var server = new ControlHttpServer("0.0.0.0", 0, "test-token", queue, control)) {
            server.publish(directory, "test-token");
            var record = JSON.parseObject(Files.readString(directory.resolve(identity.instanceId() + ".json")));
            assertEquals("127.0.0.1", record.getString("host"));
            var client = HttpClient.newHttpClient();
            for (String host : List.of(record.getString("host"), "127.0.0.2")) {
                assertEquals(200, send(client, "http://" + host + ":" + server.port(), "/info", null, true).statusCode());
            }
            for (String host : List.of("localhost", "::1", "127.1", "127.0.0.256", "127.0.0.01")) {
                assertThrows(IllegalArgumentException.class, () -> new ControlHttpServer(host, 0, "test-token", queue, control));
            }
            for (int port : List.of(-1, 65536)) {
                assertThrows(IllegalArgumentException.class, () -> new ControlHttpServer("127.0.0.1", port, "test-token", queue, control));
            }
        }
    }

    @Test void settingsRoundTripWithSafeDefaultsAndKeepHostOutOfTelemetry(@TempDir Path directory) throws Exception {
        Path file = directory.resolve("config.json");
        Files.writeString(file, "{\"control_enabled\":true}");
        ArkConfig legacy = ArkConfig.getConfig(file.toFile());
        assertTrue(legacy.control_enabled);
        assertEquals("127.0.0.1", legacy.control_host);
        assertEquals(0, legacy.control_port);
        assertEquals(60, legacy.display_fps);

        Files.writeString(file, "{\"control_enabled\":true,\"control_host\":\" 192.168.1.25 \",\"control_port\":65535}");
        ArkConfig configured = ArkConfig.getConfig(file.toFile());
        assertEquals("192.168.1.25", configured.control_host);
        assertEquals(65535, configured.control_port);
        Files.writeString(file, JSON.toJSONString(configured));
        assertEquals(configured.control_host, ArkConfig.getConfig(file.toFile()).control_host);
        assertEquals(configured.control_port, ArkConfig.getConfig(file.toFile()).control_port);
        var snapshot = WalConfigSnapshot.collect(configured);
        assertFalse(snapshot.containsKey("control_host"));
        assertEquals(65535, snapshot.get("control_port"));

        for (String port : List.of("-1", "65536", "4294967296", "12.5", "\"bad\"", "{}", "null")) {
            Files.writeString(file, "{\"control_enabled\":true,\"control_host\":{},\"control_port\":" + port + "}");
            ArkConfig invalid = ArkConfig.getConfig(file.toFile());
            assertTrue(invalid.control_enabled);
            assertEquals("127.0.0.1", invalid.control_host);
            assertEquals(0, invalid.control_port);
        }
    }

    @Test void publishingPreservesAnExistingDiscoveryDirectory(@TempDir Path directory) throws Exception {
        Path sibling = Files.writeString(directory.resolve("existing.txt"), "existing content");
        var acl = Files.getFileAttributeView(directory, AclFileAttributeView.class);
        var posix = Files.getFileAttributeView(directory, PosixFileAttributeView.class);
        if (posix != null) Files.setPosixFilePermissions(directory, PosixFilePermissions.fromString("rwxr-x---"));
        var originalAcl = acl == null ? null : acl.getAcl();
        var originalPermissions = posix == null ? null : posix.readAttributes().permissions();
        try (var discovery = new ControlDiscovery(directory, ExternalControlTest.identity(), "127.0.0.1", 8766, "test-token")) {
            assertEquals("existing content", Files.readString(sibling));
            if (acl != null) assertEquals(originalAcl, acl.getAcl());
            if (posix != null) assertEquals(originalPermissions, posix.readAttributes().permissions());
        }
        try (var entries = Files.list(directory)) {
            assertEquals(java.util.List.of(sibling), entries.toList());
        }
    }

    @Test void httpPoolRejectsWorkWhenAllWorkersAndQueueSlotsAreOccupied() throws Exception {
        ThreadPoolExecutor workers = ControlHttpServer.createWorkers();
        CountDownLatch entered = new CountDownLatch(4);
        CountDownLatch release = new CountDownLatch(1);
        try {
            Runnable block = () -> {
                entered.countDown();
                try { release.await(); }
                catch (InterruptedException e) { Thread.currentThread().interrupt(); }
            };
            for (int i = 0; i < 4; i++) workers.execute(block);
            assertTrue(entered.await(3, TimeUnit.SECONDS));
            for (int i = 0; i < 16; i++) workers.execute(block);
            assertThrows(RejectedExecutionException.class, () -> workers.execute(block));
            release.countDown();
            workers.shutdown();
            assertTrue(workers.awaitTermination(2, TimeUnit.SECONDS));
        } finally {
            release.countDown();
            workers.shutdownNow();
        }
    }

    @Test void renderQueueRejectsWhenAllSlotsAreOccupied() throws Exception {
        try (RenderCommandQueue queue = new RenderCommandQueue()) {
            var tasks = new java.util.ArrayList<Future<Object>>();
            var waiting = new java.util.ArrayList<Thread>();
            for (int i = 0; i < 64; i++) {
                var task = new FutureTask<>(() -> queue.call(() -> true, 10000));
                Thread thread = new Thread(task, "control-test-client");
                thread.setDaemon(true);
                waiting.add(thread);
                tasks.add(task);
                thread.start();
            }
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3);
            while (waiting.stream().anyMatch(t -> t.getState() != Thread.State.TIMED_WAITING) && System.nanoTime() < deadline)
                Thread.sleep(5);
            assertTrue(waiting.stream().allMatch(t -> t.getState() == Thread.State.TIMED_WAITING));
            assertEquals("render_unavailable", assertThrows(ExternalControl.Failure.class,
                    () -> queue.call(() -> fail("A full queue accepted a command"), 100)).code);
            queue.drain();
            for (Future<Object> task : tasks) assertEquals(true, task.get(1, TimeUnit.SECONDS));
        }
    }

    private static void assertError(int status, String code, HttpResponse<String> response) {
        assertEquals(status, response.statusCode());
        assertEquals(code, JSON.parseObject(response.body()).getJSONObject("error").getString("code"));
    }

    private HttpResponse<String> send(HttpClient client, String base, String path, String body, boolean auth) throws Exception {
        HttpRequest.Builder request = HttpRequest.newBuilder(URI.create(base + path)).timeout(java.time.Duration.ofSeconds(5));
        if (auth) request.header("Authorization", "Bearer test-token");
        if (body != null) request.POST(HttpRequest.BodyPublishers.ofString(body));
        return client.send(request.build(), HttpResponse.BodyHandlers.ofString());
    }
}
