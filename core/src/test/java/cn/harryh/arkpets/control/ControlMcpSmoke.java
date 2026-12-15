/** Copyright (c) 2022-2026, Harry Huang
 * At GPL-3.0 License
 */
package cn.harryh.arkpets.control;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HexFormat;
import java.security.SecureRandom;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/** Exercises two real HTTP servers through a real Node stdio client and server. */
public final class ControlMcpSmoke {
    public static void main(String[] args) throws Exception {
        if (!Files.isRegularFile(Path.of("bridge/dist/index.js"))) {
            throw new IllegalStateException("缺少 bridge/dist/index.js，请先在 bridge/ 执行 npm run build。");
        }
        Path parent = Path.of(System.getProperty("arkpets.control.smokeParent"));
        Files.createDirectories(parent);
        Path directory = Files.createTempDirectory(parent, "control-mcp-smoke-");
        try (RenderCommandQueue a = new RenderCommandQueue(); RenderCommandQueue b = new RenderCommandQueue()) {
            ExternalControl first = new ExternalControl(new ExternalControlTest.Pet(), ExternalControlTest.identity());
            ExternalControl second = new ExternalControl(new ExternalControlTest.Pet(), ExternalControlTest.identity());
            String firstToken = token();
            String secondToken = token();
            try (var one = new ControlHttpServer("0.0.0.0", 0, firstToken, a, first);
                 var two = new ControlHttpServer("127.0.0.2", 0, secondToken, b, second)) {
                one.publish(directory, firstToken);
                two.publish(directory, secondToken);
                var renderers = Executors.newScheduledThreadPool(2);
                try {
                    // Start one pet with ambient ownership to exercise explicit preemption end to end.
                    first.action("ambient-smoke", "Idle", "hold", 30000, null, "ambient");
                    renderers.scheduleAtFixedRate(() -> { a.drain(); first.tick(false); }, 0, 5, TimeUnit.MILLISECONDS);
                    renderers.scheduleAtFixedRate(() -> { b.drain(); second.tick(false); }, 0, 5, TimeUnit.MILLISECONDS);
                    ProcessBuilder smoke = new ProcessBuilder("node", "bridge/scripts/smoke.mjs", "--expect-pets=2").inheritIO();
                    smoke.environment().remove("ARKPETS_CONTROL_URL");
                    smoke.environment().remove("ARKPETS_CONTROL_TOKEN");
                    smoke.environment().put("ARKPETS_CONTROL_DIR", directory.toString());
                    Process child = smoke.start();
                    try {
                        if (!child.waitFor(30, TimeUnit.SECONDS)) throw new IllegalStateException("Control MCP smoke timed out");
                        if (child.exitValue() != 0) throw new IllegalStateException("Control MCP smoke failed: " + child.exitValue());
                    } finally {
                        if (child.isAlive()) child.destroyForcibly();
                    }
                } finally {
                    renderers.shutdownNow();
                }
            }
        } finally {
            Files.delete(directory);
        }
    }

    private static String token() {
        byte[] bytes = new byte[32];
        new SecureRandom().nextBytes(bytes);
        return HexFormat.of().formatHex(bytes);
    }
}
