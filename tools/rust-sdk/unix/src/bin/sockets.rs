use std::env;
use std::fs;
use std::io::{self, ErrorKind, Read, Write};
use std::net::{
    IpAddr, Ipv4Addr, Ipv6Addr, Shutdown, TcpListener, TcpStream, ToSocketAddrs, UdpSocket,
};
use std::os::fd::AsRawFd;
use std::os::unix::fs::FileTypeExt;
use std::os::unix::net::{UnixDatagram, UnixListener, UnixStream};
use std::path::Path;
use std::time::Duration;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const MESSAGE: &[u8; 5] = b"hello";

fn transfer(mut sender: impl Write, mut receiver: impl Read) -> io::Result<()> {
    sender.write_all(MESSAGE)?;
    let mut received = [0; MESSAGE.len()];
    receiver.read_exact(&mut received)?;
    assert_eq!(&received, MESSAGE);
    Ok(())
}

fn tcp(ip: IpAddr) -> io::Result<()> {
    let listener = TcpListener::bind((ip, 0))?;
    let address = listener.local_addr()?;
    listener.set_nonblocking(true)?;
    assert_eq!(listener.accept().unwrap_err().kind(), ErrorKind::WouldBlock);
    listener.set_nonblocking(false)?;

    let mut client = TcpStream::connect_timeout(&address, CONNECT_TIMEOUT)?;
    let (mut server, peer) = listener.accept()?;
    assert_eq!(peer, client.local_addr()?);
    assert_eq!(client.peer_addr()?, address);
    assert!(client.take_error()?.is_none());

    let interval = Some(Duration::from_millis(50));
    server.set_read_timeout(interval)?;
    assert_eq!(server.read_timeout()?, interval);
    const EAGAIN: i32 = 6;
    let timeout = server.read(&mut [0]).unwrap_err();
    assert_eq!(timeout.kind(), ErrorKind::WouldBlock);
    assert_eq!(timeout.raw_os_error(), Some(EAGAIN));
    server.set_read_timeout(None)?;
    assert_eq!(server.read_timeout()?, None);

    transfer(&client, &server)?;
    client.shutdown(Shutdown::Write)?;
    assert_eq!(server.read(&mut [0])?, 0);
    assert_eq!(
        client.write(MESSAGE).unwrap_err().kind(),
        ErrorKind::BrokenPipe
    );
    transfer(&server, &client)?;

    drop(listener);
    let refused = TcpStream::connect_timeout(&address, CONNECT_TIMEOUT).unwrap_err();
    assert_eq!(refused.kind(), ErrorKind::ConnectionRefused);
    Ok(())
}

fn udp(ip: IpAddr) -> io::Result<()> {
    let sender = UdpSocket::bind((ip, 0))?;
    let receiver = UdpSocket::bind((ip, 0))?;
    let source = sender.local_addr()?;
    let target = receiver.local_addr()?;
    receiver.set_nonblocking(true)?;
    let mut buf = [0; MESSAGE.len()];
    assert_eq!(
        receiver.recv_from(&mut buf).unwrap_err().kind(),
        ErrorKind::WouldBlock
    );
    receiver.set_nonblocking(false)?;
    assert_eq!(sender.send_to(MESSAGE, target)?, MESSAGE.len());
    assert_eq!(receiver.peek_from(&mut buf[..3])?, (3, source));
    assert_eq!(&buf[..3], b"hel");
    assert_eq!(receiver.recv_from(&mut buf)?, (MESSAGE.len(), source));
    assert_eq!(&buf, MESSAGE);

    receiver.connect(source)?;
    assert_eq!(receiver.peer_addr()?, source);
    assert_eq!(receiver.send(b"truncate")?, 8);
    assert_eq!(receiver.send(b"reply")?, buf.len());
    assert_eq!(sender.recv_from(&mut buf)?, (buf.len(), target));
    assert_eq!(&buf, b"trunc");
    assert_eq!(sender.recv_from(&mut buf)?, (buf.len(), target));
    assert_eq!(&buf, b"reply");
    Ok(())
}

fn unix() -> io::Result<()> {
    let (left, mut right) = UnixStream::pair()?;
    transfer(&left, &right)?;
    left.shutdown(Shutdown::Write)?;
    assert_eq!(right.read(&mut [0])?, 0);
    transfer(&right, &left)?;
    assert_eq!(
        UnixDatagram::pair().unwrap_err().kind(),
        ErrorKind::Unsupported
    );

    let path = Path::new("/work/rust.sock");
    let listener = UnixListener::bind(path)?;
    assert!(fs::metadata(path)?.file_type().is_socket());
    assert_eq!(listener.local_addr()?.as_pathname(), Some(path));
    let client = UnixStream::connect(path)?;
    let (server, _) = listener.accept()?;
    assert_eq!(client.peer_addr()?.as_pathname(), Some(path));
    fs::remove_file(path)?;
    assert_eq!(
        UnixStream::connect(path).unwrap_err().kind(),
        ErrorKind::NotFound
    );
    transfer(client, server)
}

fn lookup(host: &str) -> io::Result<()> {
    // The next lookup must be able to bind this port even if the previous Worker was killed.
    const PORT: u16 = 31337;
    let _listener = TcpListener::bind((Ipv4Addr::LOCALHOST, PORT))?;
    let addresses = match (host, 80).to_socket_addrs() {
        Ok(addresses) => addresses,
        Err(error) => {
            println!("{error}");
            return Ok(());
        }
    };
    for address in addresses {
        println!("{address}");
        let denied = TcpStream::connect_timeout(&address, CONNECT_TIMEOUT).unwrap_err();
        assert_eq!(denied.kind(), ErrorKind::NetworkUnreachable);
        let local = if address.is_ipv4() {
            "127.0.0.1:0"
        } else {
            "[::1]:0"
        };
        let denied = UdpSocket::bind(local)?.connect(address).unwrap_err();
        assert_eq!(denied.kind(), ErrorKind::NetworkUnreachable);
    }
    Ok(())
}

fn main() -> io::Result<()> {
    if let Some(host) = env::args().nth(1) {
        return lookup(&host);
    }
    let first_free = fs::File::open("/")?.as_raw_fd();
    for ip in [
        IpAddr::V4(Ipv4Addr::LOCALHOST),
        IpAddr::V6(Ipv6Addr::LOCALHOST),
    ] {
        tcp(ip)?;
        udp(ip)?;
    }
    unix()?;
    assert_eq!(fs::File::open("/")?.as_raw_fd(), first_free);
    println!("sockets ok");
    Ok(())
}
