/**
 * The `DBUS_SESSION_BUS_ADDRESS` test browsers launch with. It fails at once: a path under
 * `/dev/null` can never be a socket.
 * Headless Gecko and WebKitGTK still make blocking calls to the desktop session at startup
 * (portal registration, GVfs mount listing), each with D-Bus's 25-second reply timeout, so a busy
 * or activating desktop service stalled a launch for that long. A test browser has no use for the
 * session, and without a bus those libraries fall back to local defaults.
 */
export const NO_SESSION_BUS = "unix:path=/dev/null/no-session-bus";
