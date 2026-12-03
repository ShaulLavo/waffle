//! Spawns the real binary: config errors, the ready line, health, diagnostics, leases, the header
//! deadline and signal shutdown. Every wait has a hang cap; none asserts a duration.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc::{Receiver, channel};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

const HANG_CAP: Duration = Duration::from_secs(20);

/// A config edit and the stderr fragment the resulting startup failure must contain.
type ConfigCase = (Box<dyn Fn(&mut Value)>, &'static str);

struct Scratch(PathBuf);

impl Scratch {
    fn new(name: &str) -> Scratch {
        let root =
            Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        Scratch(root)
    }

    fn secret(&self, name: &str, mode: u32) -> String {
        let path = self.0.join(name);
        std::fs::write(&path, format!("{name}-{}\n", "s".repeat(40))).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode)).unwrap();
        path.to_string_lossy().into_owned()
    }

    fn config(&self, value: &Value) -> String {
        let path = self.0.join("config.json");
        std::fs::write(&path, value.to_string()).unwrap();
        path.to_string_lossy().into_owned()
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn base_config(scratch: &Scratch) -> Value {
    json!({
        "listen": { "host": "127.0.0.1", "port": 0 },
        "allowedOrigins": ["https://app.example"],
        "tcp": {
            "tokenSecretFile": scratch.secret("token", 0o600),
            "destinations": [{ "host": "db.example", "port": 5432 }]
        }
    })
}

fn relay(args: &[&str], env: &[(&str, &str)]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_waffle-relay"));
    command
        .args(args)
        .env_remove("WAFFLE_RELAY_TOKEN_SECRET")
        .env_remove("WAFFLE_RELAY_ISSUER_CREDENTIAL")
        .envs(env.iter().copied())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command
}

/// A running relay. Dropping it kills the process, so a failed assertion never leaks one.
struct Running {
    child: Child,
    lines: Receiver<String>,
    stderr: Receiver<String>,
    ready: Value,
}

impl Running {
    /// The child is owned before the ready line is awaited, so a startup failure still reaps it.
    fn start(command: &mut Command) -> Running {
        let mut child = command.spawn().unwrap();
        let lines = forward(child.stdout.take().unwrap());
        let stderr = forward(child.stderr.take().unwrap());
        let mut running = Running {
            child,
            lines,
            stderr,
            ready: Value::Null,
        };
        running.ready = next_event(&running.lines);
        assert_eq!(running.ready["event"], "ready", "{}", running.ready);
        running
    }

    fn port(&self, field: &str) -> u16 {
        self.ready[field]["port"].as_u64().unwrap() as u16
    }

    fn signal(&self, signal: i32) {
        // SAFETY: kill only sends a signal to the child this test owns.
        assert_eq!(unsafe { libc::kill(self.child.id() as i32, signal) }, 0);
    }

    fn wait(&mut self) -> ExitStatus {
        wait_capped(&mut self.child)
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn forward(output: impl Read + Send + 'static) -> Receiver<String> {
    let (sender, receiver) = channel();
    thread::spawn(move || {
        let mut lines = BufReader::new(output).lines().map_while(Result::ok);
        let _ = lines.try_for_each(|line| sender.send(line));
    });
    receiver
}

fn next_event(lines: &Receiver<String>) -> Value {
    let line = lines
        .recv_timeout(HANG_CAP)
        .expect("an event line before the hang cap");
    serde_json::from_str(&line).unwrap_or_else(|_| panic!("JSON event line: {line}"))
}

fn wait_capped(child: &mut Child) -> ExitStatus {
    let deadline = Instant::now() + HANG_CAP;
    loop {
        if let Some(status) = child.try_wait().unwrap() {
            return status;
        }
        assert!(
            Instant::now() < deadline,
            "process did not exit before the hang cap"
        );
        thread::sleep(Duration::from_millis(20));
    }
}

/// A child killed and reaped when dropped, so a failed assertion never leaks it.
struct Reaped(Child);

impl Drop for Reaped {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Runs a command that must fail at startup; returns its stderr.
fn startup_failure(command: &mut Command) -> String {
    let mut child = Reaped(command.spawn().unwrap());
    let status = wait_capped(&mut child.0);
    let mut stdout = String::new();
    let mut stderr = String::new();
    child
        .0
        .stdout
        .take()
        .unwrap()
        .read_to_string(&mut stdout)
        .unwrap();
    child
        .0
        .stderr
        .take()
        .unwrap()
        .read_to_string(&mut stderr)
        .unwrap();
    assert_eq!(status.code(), Some(1), "stderr: {stderr}");
    assert!(stdout.is_empty(), "no ready line on failure: {stdout}");
    stderr
}

fn get(port: u16, path: &str) -> (u16, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream.set_read_timeout(Some(HANG_CAP)).unwrap();
    write!(stream, "GET {path} HTTP/1.1\r\nHost: relay\r\n\r\n").unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    let status = response[9..12].parse().unwrap();
    let body = response
        .split_once("\r\n\r\n")
        .map(|(_, body)| body.to_owned())
        .unwrap_or_default();
    (status, body)
}

fn diagnostics(port: u16) -> Value {
    let (status, body) = get(port, "/diagnostics");
    assert_eq!(status, 200);
    serde_json::from_str(&body).unwrap()
}

fn until(mut condition: impl FnMut() -> bool) {
    let deadline = Instant::now() + HANG_CAP;
    while !condition() {
        assert!(
            Instant::now() < deadline,
            "condition not met before the hang cap"
        );
        thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn config_errors_exit_before_binding() {
    let scratch = Scratch::new("config-errors");
    let busy = TcpListener::bind("127.0.0.1:0").unwrap();
    let busy_port = busy.local_addr().unwrap().port();
    let cases: Vec<ConfigCase> = vec![
        (
            Box::new(|c| c["extra"] = json!(1)),
            "unknown field at line 1",
        ),
        (
            Box::new(|c| c["tcp"]["tokenSecret"] = json!("inline-not-allowed")),
            "unknown field at line 1",
        ),
        (
            Box::new(|c| c["tcp"]["destinations"] = Value::Null),
            "wrong type",
        ),
        (
            Box::new(|c| {
                c["tcp"].as_object_mut().unwrap().remove("tokenSecretFile");
            }),
            "configure tcp.tokenSecretFile",
        ),
        (
            Box::new(|c| {
                c["tcp"]["destinations"] = json!([{ "host": "mail.example", "port": 25 }])
            }),
            "allowMail",
        ),
        (
            Box::new(|c| c["tcp"]["destinations"] = json!([{ "host": "127.1", "port": 80 }])),
            "tcp.destinations[0] is not a canonical destination",
        ),
        (
            Box::new(
                |c| c["tcp"]["destinations"] = json!([{ "host": "db.example", "port": 80, "connect": { "host": "db.internal", "port": 80 } }]),
            ),
            "numeric",
        ),
        (
            Box::new(|c| c["tcp"]["limits"] = json!({ "nonsense": 1 })),
            "tcp.limits has an unknown field",
        ),
        (
            Box::new(|c| c["tcp"]["limits"] = json!({ "windowBytes": 262_145 })),
            "windowBytes",
        ),
        (
            Box::new(|c| c["tcp"]["limits"] = json!({ "maxConnections": 1.5 })),
            "maxConnections",
        ),
        (
            Box::new(|c| c["tcp"]["limits"] = json!({ "maxConnections": i64::MIN })),
            "tcp.limits.maxConnections must be an integer",
        ),
        (
            Box::new(|c| c["listen"]["port"] = json!(i64::MIN)),
            "listen.port must be an integer",
        ),
        (
            Box::new(|c| c["allowedOrigins"] = json!(["https://app.example/"])),
            "allowedOrigins[0] is not a canonical origin",
        ),
        (
            Box::new(|c| c["listen"] = json!({ "host": "localhost", "port": 0 })),
            "listen.host",
        ),
        (
            Box::new(move |c| c["listen"]["port"] = json!(busy_port)),
            "cannot listen",
        ),
        (
            Box::new(|c| c["diagnostics"] = json!({ "host": "0.0.0.0", "port": 0 })),
            "loopback",
        ),
        (
            Box::new(|c| c["tcp"]["resolver"] = json!({ "nameservers": [] })),
            "nameservers",
        ),
        (
            Box::new(|c| c["tcp"]["webtransport"] = json!({ "host": "127.0.0.1", "port": 4433 })),
            "unknown field at line 1",
        ),
        (
            Box::new(|c| {
                c["tcp"]["webtransport"] = json!({ "bind": { "host": "127.0.0.1", "port": 4433 } })
            }),
            "WebTransport carrier is not in this build",
        ),
        (
            Box::new(|c| {
                c["tcp"]["issuer"] = json!({ "credentialFile": "/nonexistent", "ttlSeconds": 60 })
            }),
            "tcp.issuer.credentialFile",
        ),
    ];
    for (mutate, expected) in cases {
        let mut config = base_config(&scratch);
        mutate(&mut config);
        let path = scratch.config(&config);
        let stderr = startup_failure(&mut relay(&["serve", "--config", &path], &[]));
        assert!(
            stderr.contains(expected),
            "expected {expected:?} in {stderr:?}"
        );
    }
    drop(busy);
}

#[test]
fn rejected_strings_and_unknown_keys_stay_out_of_stderr() {
    let scratch = Scratch::new("redaction");
    let cases: Vec<ConfigCase> = vec![
        (
            Box::new(|c| c["markerTopLevel"] = json!(1)),
            "unknown field at line 1",
        ),
        (
            Box::new(|c| c["tcp"]["destinations"][0]["markerNested"] = json!(true)),
            "unknown field at line 1",
        ),
        (
            Box::new(|c| c["tcp"]["limits"] = json!({ "markerLimit": 1 })),
            "tcp.limits has an unknown field",
        ),
        (
            Box::new(|c| {
                c["allowedOrigins"] =
                    json!(["https://app.example", "https://Marker-origin.example/"])
            }),
            "allowedOrigins[1] is not a canonical origin",
        ),
        (
            Box::new(|c| {
                c["tcp"]["destinations"] = json!([
                    { "host": "db.example", "port": 5432 },
                    { "host": "marker-destination.example:80", "port": 5432 }
                ])
            }),
            "tcp.destinations[1] is not a canonical destination",
        ),
        (
            Box::new(|c| {
                c["tcp"]["destinations"][0]["connect"] =
                    json!({ "host": "marker-override.internal:1", "port": 5432 })
            }),
            "tcp.destinations[0].connect is not a canonical destination",
        ),
    ];
    for (mutate, expected) in cases {
        let mut config = base_config(&scratch);
        mutate(&mut config);
        let path = scratch.config(&config);
        let stderr = startup_failure(&mut relay(&["serve", "--config", &path], &[]));
        assert!(
            stderr.contains(expected),
            "expected {expected:?} in {stderr:?}"
        );
        assert!(
            !stderr.to_lowercase().contains("marker"),
            "a rejected value reached stderr: {stderr:?}"
        );
    }
}

#[test]
fn secrets_need_protected_files_and_never_reach_stderr() {
    let scratch = Scratch::new("secrets");
    let mut config = base_config(&scratch);
    config["tcp"]["tokenSecretFile"] = json!(scratch.secret("loose", 0o644));
    let path = scratch.config(&config);
    let stderr = startup_failure(&mut relay(&["serve", "--config", &path], &[]));
    assert!(stderr.contains("mode 0600"), "{stderr}");

    // A secret pasted into the wrong field is a type error whose message omits the value.
    let mut config = base_config(&scratch);
    config["tcp"]["issuer"] = json!({ "ttlSeconds": "pasted-secret-value-0123456789abcdef" });
    let path = scratch.config(&config);
    let stderr = startup_failure(&mut relay(&["serve", "--config", &path], &[]));
    assert!(!stderr.contains("pasted-secret-value"), "{stderr}");

    // The environment replaces the file, which is then never read.
    let mut config = base_config(&scratch);
    config["tcp"]["tokenSecretFile"] = json!("/nonexistent/secret");
    let path = scratch.config(&config);
    let secret = "e".repeat(32);
    let mut running = Running::start(&mut relay(
        &["serve", "--config", &path],
        &[("WAFFLE_RELAY_TOKEN_SECRET", secret.as_str())],
    ));
    running.signal(libc::SIGTERM);
    assert_eq!(running.wait().code(), Some(0));
}

#[test]
fn missing_config_and_flag_misuse() {
    let stderr = startup_failure(&mut relay(
        &["serve", "--config", "/nonexistent/relay.json"],
        &[],
    ));
    assert!(stderr.contains("cannot read config"), "{stderr}");
    let stderr = startup_failure(&mut relay(&["serve"], &[]));
    assert!(stderr.contains("serve --config"), "{stderr}");
    let stderr = startup_failure(&mut relay(
        &[
            "serve",
            "--dev",
            "--listen",
            "0.0.0.0",
            "--destination",
            "db.example,5432,127.0.0.1,5432",
        ],
        &[],
    ));
    assert!(stderr.contains("loopback"), "{stderr}");
}

/// A pipe filled to capacity whose read end is never drained, so a child's first write to it
/// blocks. Returns both ends; the read end stays open so writes block instead of failing.
fn stalled_pipe() -> (OwnedFd, OwnedFd) {
    let mut fds = [0; 2];
    // SAFETY: pipe2 writes two new descriptors into the array, which are then owned below.
    assert_eq!(unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) }, 0);
    // SAFETY: both descriptors were just created and are owned by nothing else.
    let (read, write) = unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) };
    let fd = write.as_raw_fd();
    // SAFETY: fcntl and write act only on the descriptor this function owns.
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);
        assert_eq!(libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK), 0);
        let byte = *b"x";
        while libc::write(fd, byte.as_ptr().cast(), 1) == 1 {}
        // O_NONBLOCK lives on the shared open file description, so clear it for the child.
        assert_eq!(libc::fcntl(fd, libc::F_SETFL, flags), 0);
    }
    (read, write)
}

#[test]
fn shutdown_completes_while_stdout_is_stalled() {
    let scratch = Scratch::new("stalled-stdout");
    let port = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let mut config = base_config(&scratch);
    config["listen"]["port"] = json!(port);
    let path = scratch.config(&config);
    let (_unread, stalled) = stalled_pipe();
    let mut command = relay(&["serve", "--config", &path], &[]);
    command.stdout(Stdio::from(stalled)).stderr(Stdio::null());
    let mut child = Reaped(command.spawn().unwrap());
    // The ready line cannot be written, so readiness is observed on the socket.
    until(|| TcpStream::connect(("127.0.0.1", port)).is_ok());
    assert_eq!(get(port, "/healthz").0, 200);
    // SAFETY: kill only sends a signal to the child this test owns.
    assert_eq!(unsafe { libc::kill(child.0.id() as i32, libc::SIGTERM) }, 0);
    assert_eq!(wait_capped(&mut child.0).code(), Some(0));
}

#[test]
fn serves_health_and_diagnostics_then_stops_on_sigterm() {
    let scratch = Scratch::new("serve");
    let mut config = base_config(&scratch);
    config["diagnostics"] = json!({ "host": "127.0.0.1", "port": 0 });
    config["tcp"]["limits"] = json!({ "maxConnections": 3 });
    let path = scratch.config(&config);
    let mut running = Running::start(&mut relay(&["serve", "--config", &path], &[]));
    let port = running.port("listen");
    let diagnostics_port = running.port("diagnostics");
    assert_ne!(port, 0);
    assert_eq!(running.ready["listen"]["host"], "127.0.0.1");

    assert_eq!(get(port, "/healthz"), (200, r#"{"ok":true}"#.into()));
    assert_eq!(get(port, "/readyz"), (200, r#"{"ok":true}"#.into()));
    assert_eq!(get(port, "/healthz?x").0, 404);
    assert_eq!(get(port, "/diagnostics").0, 404);
    assert_eq!(get(diagnostics_port, "/healthz").0, 404);
    assert_eq!(
        diagnostics(diagnostics_port),
        json!({ "ready": true, "activeStreams": 0, "activeSessions": null, "activeLeases": 0, "flows": [] })
    );

    running.signal(libc::SIGTERM);
    assert_eq!(running.wait().code(), Some(0));
    assert_eq!(next_event(&running.lines)["event"], "stopped");
    for released in [port, diagnostics_port] {
        TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], released))).expect("port released");
    }
}

#[test]
fn sigint_stops_too() {
    let scratch = Scratch::new("sigint");
    let path = scratch.config(&base_config(&scratch));
    let mut running = Running::start(&mut relay(&["serve", "--config", &path], &[]));
    running.signal(libc::SIGINT);
    assert_eq!(running.wait().code(), Some(0));
}

#[test]
fn leases_bound_idle_peers_and_the_header_deadline_releases_them() {
    let scratch = Scratch::new("leases");
    let mut config = base_config(&scratch);
    config["diagnostics"] = json!({ "host": "127.0.0.1", "port": 0 });
    config["tcp"]["limits"] = json!({ "maxConnections": 1, "headerTimeoutMs": 1000 });
    let path = scratch.config(&config);
    let running = Running::start(&mut relay(&["serve", "--config", &path], &[]));
    let port = running.port("listen");
    let diagnostics_port = running.port("diagnostics");
    let capacity = 1 + 8;

    let idle: Vec<TcpStream> = (0..capacity)
        .map(|_| TcpStream::connect(("127.0.0.1", port)).unwrap())
        .collect();
    until(|| diagnostics(diagnostics_port)["activeLeases"] == capacity);

    // Over budget: accepted and closed before anything is read.
    let mut excess = TcpStream::connect(("127.0.0.1", port)).unwrap();
    excess.set_read_timeout(Some(HANG_CAP)).unwrap();
    let mut byte = [0u8; 1];
    // Only EOF or a reset proves the close; a read timeout would mean the peer was kept.
    let closed = match excess.read(&mut byte) {
        Ok(read) => read == 0,
        Err(error) => error.kind() == std::io::ErrorKind::ConnectionReset,
    };
    assert!(closed, "the over-budget peer was closed");
    assert_eq!(diagnostics(diagnostics_port)["activeLeases"], capacity);

    // The header deadline closes every idle peer and returns its lease.
    until(|| diagnostics(diagnostics_port)["activeLeases"] == 0);
    for mut stream in idle {
        stream.set_read_timeout(Some(HANG_CAP)).unwrap();
        let mut rest = Vec::new();
        let _ = stream.read_to_end(&mut rest);
    }
    assert_eq!(get(port, "/healthz").0, 200);
}

#[test]
fn development_scopes_that_do_not_fit_one_token_exit_before_readiness() {
    let destinations: Vec<String> = (0..129)
        .map(|index| format!("db{index}.example,5432,127.0.0.1,5432"))
        .collect();
    let mut args = vec!["serve", "--dev", "--port", "0"];
    for destination in &destinations {
        args.extend(["--destination", destination.as_str()]);
    }
    let stderr = startup_failure(&mut relay(&args, &[]));
    assert!(stderr.contains("--destination"), "{stderr}");
}

#[test]
fn development_scopes_whose_open_header_does_not_fit_exit_before_readiness() {
    // 21 names of 253 characters: their token passes the verifier (the CLI unit test checks
    // that), but the open header for any of them is over 8,192 bytes.
    let label = |tag: usize| {
        let a = "a".repeat(60);
        format!("{tag:03}.{a}.{a}.{a}.{}.example", "a".repeat(58))
    };
    let destinations: Vec<String> = (0..21)
        .map(|tag| format!("{},5432,127.0.0.1,5432", label(tag)))
        .chain(["999.example,5432,127.0.0.1,5432".to_owned()])
        .collect();
    assert_eq!(label(0).len(), 253);
    let mut args = vec!["serve", "--dev", "--port", "0"];
    for destination in &destinations {
        args.extend(["--destination", destination.as_str()]);
    }
    let stderr = startup_failure(&mut relay(&args, &[]));
    assert!(stderr.contains("open header"), "{stderr}");
}

#[test]
fn development_mode_prints_a_scoped_token() {
    let mut running = Running::start(&mut relay(
        &[
            "serve",
            "--dev",
            "--port",
            "0",
            "--destination",
            "DB.Example,5432,127.0.0.1,15432",
        ],
        &[],
    ));
    let notice = running.stderr.recv_timeout(HANG_CAP).unwrap();
    assert!(notice.starts_with("Development token"), "{notice}");
    let token = running.stderr.recv_timeout(HANG_CAP).unwrap();
    let payload = token.split('.').nth(1).unwrap();
    use base64::Engine;
    let claims: Value = serde_json::from_slice(
        &base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(payload)
            .unwrap(),
    )
    .unwrap();
    assert_eq!(claims["sub"], "local-development");
    assert_eq!(
        claims["dst"],
        json!([{ "host": "db.example", "port": 5432 }])
    );
    running.signal(libc::SIGTERM);
    assert_eq!(running.wait().code(), Some(0));
}
