use std::io::ErrorKind;
use std::net::SocketAddr;
use waffle_tcp::virtual_net::VirtualNet;

fn addr(value: &str) -> SocketAddr {
    value.parse().unwrap()
}

#[test]
fn virtual_dual_stack_metadata_conflicts_and_external_denial() {
    let mut net = VirtualNet::default();
    let port = net.listen(addr("[::]:0")).unwrap();
    assert_eq!(port, 49152);
    assert_eq!(
        net.listen(addr("127.0.0.1:49152")).unwrap_err().kind(),
        ErrorKind::AddrInUse
    );
    assert_eq!(
        net.listen(addr("192.0.2.1:0")).unwrap_err().kind(),
        ErrorKind::Unsupported
    );
    let client = net.connect(addr("127.0.0.1:49152")).unwrap();
    let server = net.peer(client).unwrap();
    assert_eq!(
        net.local_addr(server).unwrap(),
        addr("[::ffff:127.0.0.1]:49152")
    );
    assert_eq!(net.peer_addr(client).unwrap(), addr("127.0.0.1:49152"));
    assert_eq!(
        net.connect(addr("192.0.2.1:49152")).unwrap_err().kind(),
        ErrorKind::Unsupported
    );
    net.unlisten(port);
    assert_eq!(net.write(server, b"alive").unwrap(), 5);
    let mut out = [0; 5];
    assert_eq!(net.take(client, &mut out).unwrap(), 5);
    assert_eq!(&out, b"alive");
}

#[test]
fn queue_copy_partial_credit_half_close_and_stale_events() {
    let mut net = VirtualNet::default();
    let port = net.listen(addr("127.0.0.1:0")).unwrap();
    let client = net.connect(addr("127.0.0.1:49152")).unwrap();
    let server = net.peer(client).unwrap();
    let mut bytes = vec![7; (1 << 20) + 9];
    assert_eq!(net.write(client, &bytes).unwrap(), 1 << 20);
    bytes.fill(9);
    assert_eq!(
        net.write(client, b"x").unwrap_err().kind(),
        ErrorKind::WouldBlock
    );
    let mut out = [0; 65536];
    assert_eq!(net.take(server, &mut out).unwrap(), 65536);
    assert!(out.iter().all(|byte| *byte == 7));
    // Copying to a ring does not release credit until the guest consumes it.
    assert_eq!(
        net.write(client, b"x").unwrap_err().kind(),
        ErrorKind::WouldBlock
    );
    assert!(net.consumed(server, 65536));
    assert_eq!(net.write(client, b"tail").unwrap(), 4);
    net.shutdown(client).unwrap();
    assert!(net.ended(server));
    assert_eq!(
        net.write(client, b"late").unwrap_err().kind(),
        ErrorKind::BrokenPipe
    );
    net.close(client);
    net.close(server);
    assert!(!net.consumed(server, 1));
    assert_eq!(
        net.write(server, b"late").unwrap_err().kind(),
        ErrorKind::InvalidInput
    );
    net.unlisten(port);
    assert_eq!(net.listen(addr("127.0.0.1:49153")).unwrap(), 49153);
}

#[test]
fn addressless_pair_reuses_credit_half_close_and_touches_no_port() {
    let mut net = VirtualNet::default();
    let client = net.pair().unwrap();
    let server = net.peer(client).unwrap();
    assert_eq!(net.peer(server).unwrap(), client);
    assert_eq!(
        net.local_addr(client).unwrap_err().kind(),
        ErrorKind::Unsupported
    );
    assert_eq!(
        net.peer_addr(server).unwrap_err().kind(),
        ErrorKind::Unsupported
    );
    // A pair takes no ephemeral port, so the first dynamic listener still gets the first port.
    assert_eq!(net.listen(addr("127.0.0.1:0")).unwrap(), 49152);
    let bytes = vec![3; (1 << 20) + 1];
    assert_eq!(net.write(client, &bytes).unwrap(), 1 << 20);
    assert_eq!(
        net.write(client, b"x").unwrap_err().kind(),
        ErrorKind::WouldBlock
    );
    let mut out = [0; 4];
    assert_eq!(net.take(server, &mut out).unwrap(), 4);
    assert!(net.consumed(server, 4));
    assert_eq!(net.write(client, b"tail").unwrap(), 4);
    net.shutdown(server).unwrap();
    assert!(net.ended(client));
    assert!(!net.ended(server));
    net.close(client);
    assert_eq!(
        net.write(server, b"late").unwrap_err().kind(),
        ErrorKind::BrokenPipe
    );
    net.close(server);
    assert_eq!(net.listen(addr("127.0.0.1:0")).unwrap(), 49153);
}

#[test]
fn quota_retains_halves_and_reuses_released_records() {
    let mut net = VirtualNet::default();
    let pairs: Vec<_> = (0..256).map(|_| net.pair().unwrap()).collect();
    assert_eq!(net.pair().unwrap_err().kind(), ErrorKind::QuotaExceeded);
    let peer = net.peer(pairs[0]).unwrap();
    net.close(pairs[0]);
    net.close(pairs[0]);
    assert_eq!(net.usage().endpoints, 512);
    assert_eq!(net.pair().unwrap_err().kind(), ErrorKind::QuotaExceeded);
    net.close(peer);
    assert!(net.pair().is_ok());
}

#[test]
fn undelivered_bytes_cannot_release_credit() {
    let mut net = VirtualNet::default();
    let client = net.pair().unwrap();
    let peer = net.peer(client).unwrap();
    let packet = vec![7; 1 << 20];
    assert_eq!(net.write(client, &packet).unwrap(), packet.len());
    assert!(!net.consumed(peer, usize::MAX));
    assert!(!net.writable(client));
    assert_eq!(
        net.write(client, b"x").unwrap_err().kind(),
        ErrorKind::WouldBlock
    );
    let mut out = [0; 65536];
    assert_eq!(net.take(peer, &mut out).unwrap(), out.len());
    assert!(!net.writable(client));
    assert!(net.consumed(peer, usize::MAX));
    assert!(net.writable(client));
    assert_eq!(net.write(client, &out).unwrap(), out.len());
    assert!(!net.writable(client));
}

#[test]
fn stale_duplicate_close_does_not_release_a_reused_client_port() {
    let mut net = VirtualNet::default();
    let target = addr("127.0.0.1:12345");
    net.listen(target).unwrap();
    let old = net.connect(target).unwrap();
    net.close(old);
    for _ in 0..16383 {
        let client = net.connect(target).unwrap();
        let peer = net.peer(client).unwrap();
        net.close(client);
        net.close(peer);
    }
    let current = net.connect(target).unwrap();
    assert_eq!(net.local_addr(current).unwrap().port(), 49152);
    net.close(old);
    assert_eq!(
        net.listen(addr("127.0.0.1:49152")).unwrap_err().kind(),
        ErrorKind::AddrInUse
    );
}

mod udp {
    use super::addr;
    use std::io::ErrorKind;
    use waffle_tcp::virtual_net::{ENDPOINTS, VirtualNet};
    use waffle_tcp::virtual_udp::{DEFAULT_RECEIVE, Delivery, HEADER, PAYLOAD_MAX, RECORDS};

    #[test]
    fn ports_are_strict_across_aliases_wildcards_and_families() {
        let mut net = VirtualNet::default();
        let wild = net.udp_bind(addr("[::]:5353")).unwrap();
        for taken in ["127.0.0.1:5353", "0.0.0.0:5353", "[::1]:5353"] {
            assert_eq!(
                net.udp_bind(addr(taken)).unwrap_err().kind(),
                ErrorKind::AddrInUse
            );
        }
        assert_eq!(
            net.udp_bind(addr("192.0.2.1:0")).unwrap_err().kind(),
            ErrorKind::Unsupported
        );
        // UDP and TCP have separate port spaces.
        assert_eq!(net.listen(addr("127.0.0.1:5353")).unwrap(), 5353);
        let first = net.udp_bind(addr("127.0.0.1:0")).unwrap();
        let second = net.udp_bind(addr("[::1]:0")).unwrap();
        assert_eq!(net.udp_local(first).unwrap(), addr("127.0.0.1:49152"));
        assert_eq!(net.udp_local(second).unwrap(), addr("[::1]:49153"));
        net.udp_close(wild);
        assert!(net.udp_bind(addr("0.0.0.0:5353")).is_ok());
    }

    #[test]
    fn the_port_table_resolves_destinations() {
        let mut net = VirtualNet::default();
        assert_eq!(
            net.udp_receiver(5353).unwrap_err().kind(),
            ErrorKind::ConnectionRefused
        );
        let wild = net.udp_bind(addr("[::]:5353")).unwrap();
        let other = net.udp_bind(addr("127.0.0.1:0")).unwrap();
        assert_eq!(net.udp_receiver(5353).unwrap(), wild);
        assert_eq!(net.udp_receiver(49152).unwrap(), other);
        net.udp_close(wild);
        assert_eq!(
            net.udp_receiver(5353).unwrap_err().kind(),
            ErrorKind::ConnectionRefused
        );
    }

    #[test]
    fn records_keep_boundaries_sources_and_zero_length_payloads() {
        let mut net = VirtualNet::default();
        let to = net.udp_bind(addr("127.0.0.1:0")).unwrap();
        let source = addr("[::ffff:127.0.0.1]:40000");
        assert_eq!(net.udp_head(to).unwrap_err().kind(), ErrorKind::WouldBlock);
        assert_eq!(net.udp_send(to, source, b"hello").unwrap(), Delivery::First);
        assert_eq!(net.udp_send(to, source, b"").unwrap(), Delivery::Queued);
        assert_eq!(
            net.udp_send(to, addr("[::1]:7"), b"xy").unwrap(),
            Delivery::Queued
        );
        let head = net.udp_head(to).unwrap();
        assert_eq!((head.length, head.source), (5, source));
        let mut out = [0; 3];
        // A peek copies without taking; a short buffer truncates the record.
        assert_eq!(net.udp_take(to, &mut out, false).unwrap(), 3);
        assert_eq!(net.udp_take(to, &mut out, true).unwrap(), 3);
        assert_eq!(&out, b"hel");
        assert_eq!(net.udp_head(to).unwrap().length, 0);
        assert_eq!(net.udp_take(to, &mut out, true).unwrap(), 0);
        let head = net.udp_head(to).unwrap();
        assert_eq!((head.length, head.source), (2, addr("[::1]:7")));
        assert_eq!(net.udp_take(to, &mut out, true).unwrap(), 2);
        assert_eq!(net.udp_head(to).unwrap_err().kind(), ErrorKind::WouldBlock);
        assert_eq!(net.usage().chunks_issued, net.usage().chunks_free);
        let oversized = vec![0; PAYLOAD_MAX + 1];
        assert_eq!(
            net.udp_send(to, source, &oversized).unwrap_err().kind(),
            ErrorKind::InvalidInput
        );
    }

    #[test]
    fn whole_records_drop_at_the_record_and_byte_budgets() {
        let mut net = VirtualNet::default();
        let to = net.udp_bind(addr("127.0.0.1:0")).unwrap();
        let source = addr("127.0.0.1:1");
        // Empty records are charged 64 bytes and the queue holds 256 of them.
        for _ in 0..RECORDS {
            assert_ne!(net.udp_send(to, source, b"").unwrap(), Delivery::Dropped);
        }
        assert_eq!(net.udp_send(to, source, b"").unwrap(), Delivery::Dropped);
        let mut out = [0; 1];
        for _ in 0..RECORDS {
            net.udp_take(to, &mut out, true).unwrap();
        }
        // The default buffer admits three full records and drops the fourth whole.
        let big = vec![9; PAYLOAD_MAX];
        let fits = DEFAULT_RECEIVE / (HEADER + PAYLOAD_MAX);
        for _ in 0..fits {
            assert_ne!(net.udp_send(to, source, &big).unwrap(), Delivery::Dropped);
        }
        assert_eq!(net.udp_send(to, source, &big).unwrap(), Delivery::Dropped);
        let mut payload = vec![0; PAYLOAD_MAX];
        assert_eq!(net.udp_take(to, &mut payload, true).unwrap(), PAYLOAD_MAX);
        assert!(payload.iter().all(|byte| *byte == 9));
        net.udp_limit(to, 0).unwrap();
        assert_eq!(net.udp_send(to, source, b"x").unwrap(), Delivery::Dropped);
        net.udp_close(to);
        assert_eq!(net.usage().endpoints, 0);
        assert_eq!(net.usage().chunks_issued, net.usage().chunks_free);
    }

    #[test]
    fn datagram_records_share_the_endpoint_budget_with_stream_pairs() {
        let mut net = VirtualNet::default();
        net.listen(addr("127.0.0.1:80")).unwrap();
        for _ in 0..ENDPOINTS / 2 - 1 {
            net.connect(addr("127.0.0.1:80")).unwrap();
        }
        let one = net.udp_bind(addr("127.0.0.1:0")).unwrap();
        net.udp_bind(addr("127.0.0.1:0")).unwrap();
        assert_eq!(
            net.udp_bind(addr("127.0.0.1:0")).unwrap_err().kind(),
            ErrorKind::QuotaExceeded
        );
        assert_eq!(
            net.connect(addr("127.0.0.1:80")).unwrap_err().kind(),
            ErrorKind::QuotaExceeded
        );
        net.udp_close(one);
        // A pair needs two free records; one is not enough.
        assert_eq!(
            net.connect(addr("127.0.0.1:80")).unwrap_err().kind(),
            ErrorKind::QuotaExceeded
        );
        assert!(net.udp_bind(addr("[::]:0")).is_ok());
        net.dispose();
        assert_eq!(net.usage().endpoints, 0);
    }
}
