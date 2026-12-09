//! Datagram sockets of the virtual namespace: a UDP port table and whole-record receive queues.
//!
//! A bound datagram socket is one endpoint record of the shared ENDPOINTS budget, so the TCP
//! worst case still bounds the chunk pool. Records live in the same counted chunk pool as stream
//! bytes. A record is admitted whole or dropped whole; nothing allocates past the pool's slabs.
use crate::virtual_net::{
    ENDPOINTS, FIRST_PORT, LIMIT, PORTS, Queue, VirtualNet, quota, virtual_address,
};
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

/// Fixed record header: payload length (u32 LE), source port (u16 LE), family (4 or 6), zero,
/// then the 4- or 16-byte source address.
pub const HEADER: usize = 24;
/// Every record is charged at least this many bytes against the receive buffer.
pub const RECORD_CHARGE: usize = 64;
/// Records one receive queue holds, whatever their sizes.
pub const RECORDS: usize = 256;
/// Default receive buffer in bytes (Linux `net.core.rmem_default`).
pub const DEFAULT_RECEIVE: usize = 212_992;
/// Largest payload of one record: an IPv6 UDP datagram without jumbograms.
pub const PAYLOAD_MAX: usize = 65_527;
const FAMILY_V4: u8 = 4;
const FAMILY_V6: u8 = 6;
const _: () = assert!(HEADER + PAYLOAD_MAX <= LIMIT && HEADER <= RECORD_CHARGE);

pub(crate) struct Datagram {
    id: u32,
    local: SocketAddr,
    pub(crate) received: Queue,
    /// Charged bytes of the queued records, never above `limit`.
    charged: usize,
    records: usize,
    limit: usize,
}

/// What became of one sent datagram. Overflow drops the whole record, as UDP does.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum Delivery {
    Dropped,
    Queued,
    /// Queued into an empty queue: the receiver turns readable.
    First,
}

/// A queued record's size and source, without taking it.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub struct Head {
    pub length: usize,
    pub source: SocketAddr,
}

fn charge(length: usize) -> usize {
    (HEADER + length).max(RECORD_CHARGE)
}

fn encode_header(source: SocketAddr, length: usize) -> [u8; HEADER] {
    let mut header = [0; HEADER];
    header[..4].copy_from_slice(&(length as u32).to_le_bytes());
    header[4..6].copy_from_slice(&source.port().to_le_bytes());
    match source.ip() {
        IpAddr::V4(ip) => {
            header[6] = FAMILY_V4;
            header[8..12].copy_from_slice(&ip.octets());
        }
        IpAddr::V6(ip) => {
            header[6] = FAMILY_V6;
            header[8..24].copy_from_slice(&ip.octets());
        }
    }
    header
}

fn decode_header(header: &[u8; HEADER]) -> Head {
    let length = u32::from_le_bytes(header[..4].try_into().unwrap()) as usize;
    let port = u16::from_le_bytes(header[4..6].try_into().unwrap());
    let ip: IpAddr = if header[6] == FAMILY_V4 {
        Ipv4Addr::from(<[u8; 4]>::try_from(&header[8..12]).unwrap()).into()
    } else {
        Ipv6Addr::from(<[u8; 16]>::try_from(&header[8..24]).unwrap()).into()
    };
    Head {
        length,
        source: SocketAddr::new(ip, port),
    }
}

impl VirtualNet {
    fn udp_port(&self, port: u16) -> Result<usize, usize> {
        self.udp_ports.binary_search_by_key(&port, |entry| entry.0)
    }
    fn udp_available(&self) -> io::Result<u16> {
        let start = u32::from(self.next_udp_port.max(FIRST_PORT) - FIRST_PORT);
        for offset in 0..PORTS as u32 {
            let port = FIRST_PORT + ((start + offset) % PORTS as u32) as u16;
            if self.udp_port(port).is_err() {
                return Ok(port);
            }
        }
        Err(io::ErrorKind::AddrNotAvailable.into())
    }
    fn datagram(&self, id: u32) -> io::Result<usize> {
        self.datagrams
            .binary_search_by_key(&id, |datagram| datagram.id)
            .map_err(|_| io::ErrorKind::InvalidInput.into())
    }
    /// Bind a datagram socket. Ports are strict across loopback aliases, wildcards and families;
    /// port 0 picks an ephemeral port. The new record takes one endpoint slot.
    pub fn udp_bind(&mut self, address: SocketAddr) -> io::Result<u32> {
        virtual_address(address.ip())?;
        if self.records() == ENDPOINTS {
            return Err(quota());
        }
        let port = match address.port() {
            0 => self.udp_available()?,
            port => port,
        };
        let Err(position) = self.udp_port(port) else {
            return Err(io::ErrorKind::AddrInUse.into());
        };
        let id = self.next_id()?;
        if address.port() == 0 {
            self.next_udp_port = if port == u16::MAX {
                FIRST_PORT
            } else {
                port + 1
            };
        }
        self.udp_ports.insert(position, (port, id));
        // Ids only rise, so the new record sorts last.
        self.datagrams.push(Datagram {
            id,
            local: SocketAddr::new(address.ip(), port),
            received: Queue::default(),
            charged: 0,
            records: 0,
            limit: DEFAULT_RECEIVE,
        });
        Ok(id)
    }
    /// The record bound to `port`, the destination of loopback traffic to that port.
    /// ConnectionRefused when no socket holds it, the case ICMP reports as port unreachable.
    pub fn udp_receiver(&self, port: u16) -> io::Result<u32> {
        let position = self
            .udp_port(port)
            .map_err(|_| io::Error::from(io::ErrorKind::ConnectionRefused))?;
        Ok(self.udp_ports[position].1)
    }
    pub fn udp_local(&self, id: u32) -> io::Result<SocketAddr> {
        Ok(self.datagrams[self.datagram(id)?].local)
    }
    /// Set the receive buffer in bytes, at most one stream queue. Queued records stay.
    pub fn udp_limit(&mut self, id: u32, bytes: usize) -> io::Result<()> {
        let position = self.datagram(id)?;
        self.datagrams[position].limit = bytes.min(LIMIT);
        Ok(())
    }
    /// Queue one whole record on `to`, or drop it whole when the record count, the receive
    /// buffer or the chunk pool has no room.
    pub fn udp_send(&mut self, to: u32, source: SocketAddr, bytes: &[u8]) -> io::Result<Delivery> {
        if bytes.len() > PAYLOAD_MAX {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let position = self.datagram(to)?;
        let target = &mut self.datagrams[position];
        let cost = charge(bytes.len());
        if target.records == RECORDS || target.charged + cost > target.limit {
            return Ok(Delivery::Dropped);
        }
        if !target
            .received
            .reserve(&mut self.pool, HEADER + bytes.len())
        {
            return Ok(Delivery::Dropped);
        }
        target
            .received
            .push(&mut self.pool, &encode_header(source, bytes.len()));
        target.received.push(&mut self.pool, bytes);
        target.records += 1;
        target.charged += cost;
        Ok(if target.records == 1 {
            Delivery::First
        } else {
            Delivery::Queued
        })
    }
    /// The oldest record's length and source. WouldBlock when the queue is empty.
    pub fn udp_head(&self, id: u32) -> io::Result<Head> {
        let datagram = &self.datagrams[self.datagram(id)?];
        if datagram.records == 0 {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        let mut header = [0; HEADER];
        datagram.received.peek(&self.pool, 0, &mut header);
        Ok(decode_header(&header))
    }
    /// Copy the oldest record's payload into `out` (truncating), and take the record when
    /// `consume` is set. Returns the bytes copied.
    pub fn udp_take(&mut self, id: u32, out: &mut [u8], consume: bool) -> io::Result<usize> {
        let head = self.udp_head(id)?;
        let position = self.datagram(id)?;
        let datagram = &mut self.datagrams[position];
        let copied = out.len().min(head.length);
        datagram
            .received
            .peek(&self.pool, HEADER, &mut out[..copied]);
        if consume {
            datagram
                .received
                .discard(&mut self.pool, HEADER + head.length);
            datagram.records -= 1;
            datagram.charged -= charge(head.length);
        }
        Ok(copied)
    }
    /// Release the record, its queued chunks and its port.
    pub fn udp_close(&mut self, id: u32) {
        let Ok(position) = self.datagram(id) else {
            return;
        };
        let mut datagram = self.datagrams.remove(position);
        datagram.received.clear(&mut self.pool);
        if let Ok(port) = self.udp_port(datagram.local.port()) {
            self.udp_ports.remove(port);
        }
    }
}
