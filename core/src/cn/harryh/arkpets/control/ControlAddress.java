/** Copyright (c) 2022-2026, Harry Huang
 * At GPL-3.0 License
 */
package cn.harryh.arkpets.control;

import java.util.regex.Pattern;

/** Validates IPv4 listener settings shared by the launcher and the control server. */
public final class ControlAddress {
    public static final String LOOPBACK = "127.0.0.1";
    public static final String WILDCARD = "0.0.0.0";
    public static final int AUTOMATIC_PORT = 0;

    private static final String OCTET = "(?:0|[1-9][0-9]?|1[0-9]{2}|2[0-4][0-9]|25[0-5])";
    private static final Pattern IPV4 = Pattern.compile(OCTET + "(?:\\." + OCTET + "){3}");

    private ControlAddress() {
    }

    public static boolean isValidHost(String host) {
        return host != null && IPV4.matcher(host).matches();
    }

    public static boolean isValidPort(int port) {
        return port >= AUTOMATIC_PORT && port <= 65535;
    }

    /** Parses a port setting, returning {@code -1} for invalid input. */
    public static int parsePort(String value) {
        String text = value.strip();
        if (text.isEmpty() || text.length() > 5 || !text.chars().allMatch(c -> c >= '0' && c <= '9')) return -1;
        int port = Integer.parseInt(text);
        return isValidPort(port) ? port : -1;
    }
}
