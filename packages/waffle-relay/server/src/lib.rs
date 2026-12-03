//! Native Waffle relay server. See `docs/reference.md` and ADR 007.
//!
//! The binary is a thin shell around this library so tests can drive config, policy, tokens and
//! the resolver contract directly.

pub mod address;
pub mod admission;
pub mod cli;
pub mod config;
pub mod destination;
pub mod error;
pub mod js;
pub mod log;
pub mod policy;
pub mod resolver;
pub mod server;
pub mod token;
pub mod webtransport;
