//! Native Waffle relay server. See `docs/reference.md` and ADR 007.
//!
//! The binary is a thin shell around this library so tests can drive config, policy, tokens and
//! the resolver contract directly.

pub mod address;
pub mod admission;
pub mod chain;
pub mod cli;
pub mod config;
pub mod destination;
pub mod dns;
pub mod error;
pub mod flows;
pub mod head;
pub mod issuer;
pub mod js;
pub mod log;
pub mod policy;
pub mod protocol;
pub mod resolver;
pub mod server;
pub mod stream;
pub mod token;
pub mod udp;
pub mod websocket;
pub mod webtransport;
