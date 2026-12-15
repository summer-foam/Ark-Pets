/** Copyright (c) 2022-2026, Harry Huang
 * At GPL-3.0 License
 */
package cn.harryh.arkpets.control;

import cn.harryh.arkpets.utils.Logger;
import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONWriter;

import java.io.IOException;
import java.net.BindException;
import java.nio.file.*;
import java.nio.file.attribute.*;
import java.security.SecureRandom;
import java.util.*;

/** Publishes the private endpoint of one running desktop pet. */
public final class ControlDiscovery implements AutoCloseable {
    public record Identity(int protocolVersion, String instanceId, long pid, Long processStartMs,
                           String label, String model, String title, String appVersion) {
        public static Identity create(String label, String asset, String title, String version) {
            ProcessHandle process = ProcessHandle.current();
            String path = asset.replace('\\', '/').replaceFirst("/+$", "");
            String model = path.substring(path.lastIndexOf('/') + 1).replaceAll("[^\\p{L}\\p{N}_. -]", "_");
            if (model.isBlank() || model.equals(".") || model.equals("..")) model = "model";
            return new Identity(2, UUID.randomUUID().toString(), process.pid(),
                    process.info().startInstant().map(i -> i.toEpochMilli()).orElse(null),
                    Objects.requireNonNullElse(label, ""), model, title, version);
        }

        Map<String, Object> fields() {
            Map<String, Object> fields = new LinkedHashMap<>();
            fields.put("protocolVersion", protocolVersion);
            fields.put("instanceId", instanceId);
            fields.put("pid", pid);
            fields.put("processStartMs", processStartMs);
            fields.put("label", label);
            fields.put("model", model);
            fields.put("title", title);
            fields.put("appVersion", appVersion);
            return fields;
        }
    }

    private static final String HOST = "ARKPETS_CONTROL_HOST";
    private static final String PORT = "ARKPETS_CONTROL_PORT";
    private static final String TOKEN = "ARKPETS_CONTROL_TOKEN";
    private final Path file;
    private final Thread shutdownHook;

    public static boolean enabled(boolean configured) {
        return configured || System.getenv(HOST) != null || System.getenv(PORT) != null || System.getenv(TOKEN) != null;
    }

    public static ControlHttpServer start(RenderCommandQueue queue, ExternalControl control, String host, int port) {
        return start(queue, control, host, port, System.getenv());
    }

    static ControlHttpServer start(RenderCommandQueue queue, ExternalControl control, String host, int port,
                                   Map<String, String> environment) {
        if (environment.containsKey(HOST)) {
            String override = environment.get(HOST).strip();
            if (ControlAddress.isValidHost(override)) host = override;
            else Logger.warn("Control", HOST + " 无效，使用配置中的 IPv4 地址");
        }
        if (environment.containsKey(PORT)) {
            int override = ControlAddress.parsePort(environment.get(PORT));
            if (override >= 0) port = override;
            else Logger.warn("Control", PORT + " 无效，使用配置中的端口");
        }
        ControlHttpServer server = null;
        try {
            String token = environment.get(TOKEN);
            if (token == null) {
                byte[] bytes = new byte[32];
                new SecureRandom().nextBytes(bytes);
                token = HexFormat.of().formatHex(bytes);
            }
            try {
                server = new ControlHttpServer(host, port, token, queue, control);
            } catch (BindException e) {
                if (port == ControlAddress.AUTOMATIC_PORT) throw e;
                server = new ControlHttpServer(host, ControlAddress.AUTOMATIC_PORT, token, queue, control);
                Logger.warn("Control", "外部控制固定端口 " + port + " 绑定失败，已自动回退到端口 " + server.port());
            }
            server.publish(directory(environment), token);
            Logger.info("Control", "外部控制已启动，端口 " + server.port() + "，实例 " + control.identity().instanceId());
            return server;
        } catch (IOException | RuntimeException e) {
            if (server != null) {
                port = server.port();
                server.close();
            }
            Logger.warn("Control", "外部控制启动失败，端口 " + port + "，原因 " + e.getClass().getSimpleName());
            return null;
        }
    }

    private static Path directory(Map<String, String> environment) {
        String override = environment.get("ARKPETS_CONTROL_DIR");
        if (override != null && !override.isBlank()) return Path.of(override);
        String local = environment.get("LOCALAPPDATA");
        if (System.getProperty("os.name").startsWith("Windows") && local != null && !local.isBlank())
            return Path.of(local, "ArkPets", "control");
        return Path.of(System.getProperty("user.home"), ".arkpets", "control");
    }

    ControlDiscovery(Path directory, Identity identity, String host, int port, String token) throws IOException {
        if (!Files.exists(directory, LinkOption.NOFOLLOW_LINKS)) {
            Files.createDirectories(directory.toAbsolutePath().getParent());
            boolean created;
            try {
                Files.createDirectory(directory);
                created = true;
            } catch (FileAlreadyExistsException e) {
                created = false;
            }
            if (created) restrict(directory, true);
        }
        if (!Files.isDirectory(directory, LinkOption.NOFOLLOW_LINKS)) throw new IOException("Invalid discovery directory");
        file = directory.resolve(identity.instanceId() + ".json");
        Path temporary = Files.createTempFile(directory, ".control-", ".tmp");
        boolean published = false;
        shutdownHook = new Thread(this::delete, "arkpets-control-discovery");
        try {
            restrict(temporary, false);
            Map<String, Object> fields = identity.fields();
            fields.put("host", host);
            fields.put("port", port);
            fields.put("token", token);
            Files.writeString(temporary, JSON.toJSONString(fields, JSONWriter.Feature.WriteMapNullValue));
            try {
                Files.move(temporary, file, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
            } catch (AtomicMoveNotSupportedException e) {
                Files.move(temporary, file, StandardCopyOption.REPLACE_EXISTING);
            }
            published = true;
            Runtime.getRuntime().addShutdownHook(shutdownHook);
        } catch (RuntimeException e) {
            if (published) delete();
            throw e;
        } finally {
            Files.deleteIfExists(temporary);
        }
    }

    private static void restrict(Path path, boolean directory) throws IOException {
        if (Files.getFileAttributeView(path, PosixFileAttributeView.class) != null) {
            Files.setPosixFilePermissions(path, PosixFilePermissions.fromString(directory ? "rwx------" : "rw-------"));
            return;
        }
        AclFileAttributeView acl = Files.getFileAttributeView(path, AclFileAttributeView.class, LinkOption.NOFOLLOW_LINKS);
        if (acl != null) {
            String username = System.getProperty("user.name");
            String domain = System.getenv("USERDOMAIN");
            String account = domain == null || domain.isBlank() ? username : domain + "\\" + username;
            UserPrincipal user = path.getFileSystem().getUserPrincipalLookupService().lookupPrincipalByName(account);
            AclEntry.Builder entry = AclEntry.newBuilder().setType(AclEntryType.ALLOW)
                    .setPrincipal(user).setPermissions(EnumSet.allOf(AclEntryPermission.class));
            if (directory) entry.setFlags(AclEntryFlag.DIRECTORY_INHERIT, AclEntryFlag.FILE_INHERIT);
            acl.setAcl(List.of(entry.build()));
        }
    }

    private void delete() {
        try { Files.deleteIfExists(file); }
        catch (IOException e) { Logger.warn("Control", "无法清理外部控制发现文件"); }
    }

    @Override
    public void close() {
        try { Runtime.getRuntime().removeShutdownHook(shutdownHook); }
        catch (IllegalStateException ignored) { /* Shutdown is already in progress. */ }
        delete();
    }
}
