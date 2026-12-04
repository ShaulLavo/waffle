mod support;
use socket2::{Domain, Protocol, Socket, Type};
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, Ipv6Addr, Shutdown, SocketAddr, TcpStream};
use std::thread;
use std::time::{Duration, Instant};
use waffle_tcp::{Tcp, native::NativeHost};

fn wait<T>(mut operation: impl FnMut() -> io::Result<T>) -> T {
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        match operation() {
            Ok(value) => return value,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
            Err(error) => panic!("{error}"),
        }
        assert!(Instant::now() < deadline, "transport did not become ready");
        thread::sleep(Duration::from_millis(1));
    }
}

fn write_all(tcp: &mut Tcp<NativeHost>, id: waffle_tcp::SocketId, bytes: &[u8]) {
    let mut at = 0;
    while at < bytes.len() {
        let count = wait(|| tcp.write(id, &bytes[at..]));
        assert!(count > 0 && count <= bytes.len() - at);
        at += count;
    }
}
fn read_exact(tcp: &mut Tcp<NativeHost>, id: waffle_tcp::SocketId, bytes: &mut [u8]) {
    let mut at = 0;
    while at < bytes.len() {
        let count = wait(|| tcp.read(id, &mut bytes[at..]));
        assert!(count > 0 && count <= bytes.len() - at);
        at += count;
    }
}

fn assert_unaccepted_peer_closed(mut peer: TcpStream) {
    peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let ended = peer.read(&mut [0]);
    assert!(
        matches!(ended, Ok(0))
            || ended.is_err_and(|error| matches!(
                error.kind(),
                io::ErrorKind::ConnectionReset | io::ErrorKind::ConnectionAborted
            ))
    );
}

#[test]
fn unspecified_listener_accepts_ipv4() {
    let mut tcp = Tcp::new(NativeHost::default());
    let listener = tcp.listen_default(0).unwrap();
    let address = SocketAddr::new(
        Ipv4Addr::LOCALHOST.into(),
        tcp.local_addr(listener).unwrap().port(),
    );
    let mut client = TcpStream::connect_timeout(&address, Duration::from_secs(2)).unwrap();
    client.write_all(b"pending request").unwrap();
    client.shutdown(Shutdown::Write).unwrap();
    let conn = wait(|| tcp.accept(listener));
    let mut bytes = [0; 32];
    read_exact(&mut tcp, conn, &mut bytes[..15]);
    assert_eq!(&bytes[..15], b"pending request");
    assert_eq!(wait(|| tcp.read(conn, &mut bytes)), 0);
    write_all(&mut tcp, conn, b"reply");
    tcp.shutdown(conn).unwrap();
    client
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let mut response = Vec::new();
    client.read_to_end(&mut response).unwrap();
    assert_eq!(response, b"reply");
}

#[test]
fn native_client_uses_nonblocking_io_and_typed_addresses() {
    let mut tcp = Tcp::new(NativeHost::default());
    let listener = tcp.listen("127.0.0.1:0".parse().unwrap()).unwrap();
    let address = tcp.local_addr(listener).unwrap();
    let client = tcp.connect(address).unwrap();
    write_all(&mut tcp, client, b"ping");
    let server = wait(|| tcp.accept(listener));
    let mut bytes = [0; 4];
    read_exact(&mut tcp, server, &mut bytes);
    assert_eq!(&bytes, b"ping");
    assert_eq!(
        tcp.local_addr(client).unwrap(),
        tcp.peer_addr(server).unwrap()
    );
    assert_eq!(
        tcp.peer_addr(client).unwrap(),
        tcp.local_addr(server).unwrap()
    );
    assert_eq!(
        tcp.read(server, &mut bytes).unwrap_err().kind(),
        io::ErrorKind::WouldBlock
    );
    tcp.shutdown(server).unwrap();
    assert_eq!(wait(|| tcp.read(client, &mut bytes)), 0);
    assert_eq!(
        tcp.write(server, b"closed").unwrap_err().kind(),
        io::ErrorKind::BrokenPipe
    );
    write_all(&mut tcp, client, b"pong");
    read_exact(&mut tcp, server, &mut bytes);
}

#[test]
fn listener_close_terminates_unaccepted_peer_but_keeps_accepted_streams_alive() {
    let mut tcp = Tcp::new(NativeHost::default());
    let listener = tcp.listen("127.0.0.1:0".parse().unwrap()).unwrap();
    let address = tcp.local_addr(listener).unwrap();
    let client = tcp.connect(address).unwrap();
    let server = wait(|| tcp.accept(listener));
    let unaccepted = TcpStream::connect(address).unwrap();
    tcp.close(listener).unwrap();
    // The queued peer belongs to this listener even if another test now owns the port.
    assert_unaccepted_peer_closed(unaccepted);
    write_all(&mut tcp, client, b"live");
    let mut bytes = [0; 4];
    read_exact(&mut tcp, server, &mut bytes);
    tcp.close(client).unwrap();
    tcp.close(server).unwrap();
    assert!(tcp.accept(listener).is_err());
}

#[test]
fn dropping_transport_closes_listener_even_without_explicit_close() {
    let unaccepted = {
        let mut tcp = Tcp::new(NativeHost::default());
        let listener = tcp.listen("127.0.0.1:0".parse().unwrap()).unwrap();
        TcpStream::connect(tcp.local_addr(listener).unwrap()).unwrap()
    };
    assert_unaccepted_peer_closed(unaccepted);
}

#[cfg(target_os = "linux")]
#[test]
fn unspecified_listener_falls_back_without_ipv6() {
    use std::os::unix::process::CommandExt;
    if std::env::var_os("WAFFLE_TEST_NO_IPV6").is_some() {
        assert_eq!(
            std::net::TcpListener::bind(("::", 0))
                .unwrap_err()
                .raw_os_error(),
            Some(libc::EAFNOSUPPORT)
        );
        unspecified_listener_accepts_ipv4();
        return;
    }
    let mut child = std::process::Command::new(std::env::current_exe().unwrap());
    child
        .args(["--exact", "unspecified_listener_falls_back_without_ipv6"])
        .env("WAFFLE_TEST_NO_IPV6", "1");
    unsafe {
        child.pre_exec(support::deny_ipv6_socket);
    }
    assert!(child.status().unwrap().success());
}

#[test]
fn real_ipv6_loopback_when_available() {
    let probe = match std::net::TcpListener::bind(("::1", 0)) {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("SKIP IPv6 loopback unavailable: {error}");
            return;
        }
    };
    drop(probe);
    let mut tcp = Tcp::new(NativeHost::default());
    let listener = tcp.listen_default(0).unwrap();
    assert!(tcp.local_addr(listener).unwrap().is_ipv6());
    let mut client = TcpStream::connect(("::1", tcp.local_addr(listener).unwrap().port())).unwrap();
    client.write_all(b"ipv6").unwrap();
    let server = wait(|| tcp.accept(listener));
    assert!(tcp.local_addr(server).unwrap().is_ipv6());
    assert!(tcp.peer_addr(server).unwrap().ip().is_loopback());
    let mut bytes = [0; 4];
    read_exact(&mut tcp, server, &mut bytes);
    assert_eq!(&bytes, b"ipv6");
    eprintln!("IPv6 loopback exercised");
}

#[test]
fn listener_close_terminates_unaccepted_peer_with_eof_or_reset() {
    let mut tcp = Tcp::new(NativeHost::default());
    let listener = tcp.listen("127.0.0.1:0".parse().unwrap()).unwrap();
    let address = tcp.local_addr(listener).unwrap();
    let client = TcpStream::connect(address).unwrap();
    tcp.close(listener).unwrap();
    assert_unaccepted_peer_closed(client);
}

fn ipv6_only_control() -> Option<(Socket, Socket, SocketAddr)> {
    let open_ipv6 = || Socket::new(Domain::IPV6, Type::STREAM, Some(Protocol::TCP));
    let Ok(first) = open_ipv6() else {
        eprintln!("SKIP IPv6-only control: IPv6 unavailable");
        return None;
    };
    let ipv6_address = SocketAddr::new(Ipv6Addr::UNSPECIFIED.into(), 0);
    let candidates = std::iter::once(first).chain(std::iter::repeat_with(|| open_ipv6().unwrap()));
    let mut occupied = Vec::new();
    for control in candidates.take(16) {
        control.set_only_v6(true).unwrap();
        control.bind(&ipv6_address.into()).unwrap();
        let port = control.local_addr().unwrap().as_socket().unwrap().port();
        let address = SocketAddr::new(Ipv4Addr::LOCALHOST.into(), port);
        // The IPv6-only bind leaves IPv4 free. Bind without listening so the probe
        // cannot connect to another test's listener on the same port.
        let reservation = Socket::new(Domain::IPV4, Type::STREAM, Some(Protocol::TCP)).unwrap();
        match reservation.bind(&address.into()) {
            Ok(()) => return Some((control, reservation, address)),
            // Keep this IPv6 port occupied so the next candidate gets a different one.
            Err(error) if error.kind() == io::ErrorKind::AddrInUse => occupied.push(control),
            Err(error) => panic!("cannot reserve IPv4 control address {address}: {error}"),
        }
    }
    panic!("could not reserve a port for the IPv6-only control and the IPv4 probe");
}

#[test]
fn ipv6_only_os_default_is_overridden_for_unspecified_listener() {
    let Some((control, _ipv4_reservation, address)) = ipv6_only_control() else {
        return;
    };
    control.listen(8).unwrap();
    assert!(TcpStream::connect_timeout(&address, Duration::from_secs(1)).is_err());
    unspecified_listener_accepts_ipv4();
}
