//! `waffle-relay serve --config <file>` and `waffle-relay serve --dev ...`.

use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use clap::{Args, Parser, Subcommand};
use serde_json::json;

use crate::config::{self, DEV_TOKEN_SECONDS, Environment, ServeConfig};
use crate::destination::{Target, canonical_destination};
use crate::policy::{DestinationEntry, Limits, Policy};
use crate::token;

#[derive(Debug, Parser)]
#[command(
    name = "waffle-relay",
    version,
    about = "Waffle's authenticated TCP relay"
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Debug, Subcommand)]
pub enum Command {
    /// Run the relay.
    Serve(ServeArgs),
}

#[derive(Debug, Args)]
pub struct ServeArgs {
    /// Operator config file (JSON). Required outside development mode.
    #[arg(long, value_name = "FILE")]
    pub config: Option<PathBuf>,
    /// Development mode: loopback only, a random secret, explicit loopback overrides.
    #[arg(long)]
    pub dev: bool,
    /// Development listen address (numeric loopback).
    #[arg(long, value_name = "IP")]
    pub listen: Option<String>,
    /// Development listen port; 0 picks a free port.
    #[arg(long, value_name = "PORT")]
    pub port: Option<String>,
    /// Development allowed Origin. Repeatable.
    #[arg(long, value_name = "ORIGIN")]
    pub origin: Vec<String>,
    /// Development destination `host,port,numeric-host,port`. Repeatable.
    #[arg(long, value_name = "DESTINATION")]
    pub destination: Vec<String>,
}

const DEV_PORT: u16 = 8787;
const DEV_ORIGIN: &str = "http://localhost:3000";
const DEV_SUBJECT: &str = "local-development";

pub fn serve_config(args: &ServeArgs, env: &dyn Environment) -> Result<ServeConfig, String> {
    if args.dev {
        return dev_config(args);
    }
    let dev_flags = args.listen.is_some()
        || args.port.is_some()
        || !args.origin.is_empty()
        || !args.destination.is_empty();
    match (&args.config, dev_flags) {
        (Some(path), false) => config::load(path, env),
        _ => Err("use `serve --config <file>`, or `serve --dev` for development flags".into()),
    }
}

fn dev_config(args: &ServeArgs) -> Result<ServeConfig, String> {
    if args.config.is_some() {
        return Err("development mode never loads a config file or issuer".into());
    }
    let ip: IpAddr = args
        .listen
        .as_deref()
        .unwrap_or("127.0.0.1")
        .parse()
        .map_err(|_| "--listen must be numeric loopback")?;
    let port = match &args.port {
        Some(port) => port
            .parse()
            .map_err(|_| "--port must be an integer from 0 through 65535")?,
        None => DEV_PORT,
    };
    if !is_dev_loopback(ip) {
        return Err("the development relay must listen on numeric loopback".into());
    }
    let origins = if args.origin.is_empty() {
        vec![DEV_ORIGIN.to_owned()]
    } else {
        args.origin.clone()
    };
    let origins = config::origins(&origins, "--origin")?;
    let destinations = args
        .destination
        .iter()
        .map(|value| dev_destination(value))
        .collect::<Result<Vec<_>, _>>()?;
    if destinations.is_empty() {
        return Err("development mode requires at least one --destination".into());
    }
    let mut secret = [0u8; 32];
    getrandom::fill(&mut secret).map_err(|error| format!("random secret: {error}"))?;
    let policy = Policy::new(&secret, destinations, None, Limits::default(), origins)?;
    let dev_token = dev_token(&policy)?;
    Ok(ServeConfig {
        listen: SocketAddr::new(ip, port),
        diagnostics: None,
        policy,
        nameservers: Vec::new(),
        webtransport: None,
        dev_token: Some(dev_token),
    })
}

/// One token scoped to every development destination. The verifier must accept it before the
/// relay binds, so a ready development relay always has a usable token.
fn dev_token(policy: &Policy) -> Result<String, String> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "the system clock is before 1970")?
        .as_secs() as i64;
    let scope: Vec<&Target> = policy.destinations.keys().collect();
    let claims = json!({
        "exp": now + DEV_TOKEN_SECONDS,
        "sub": DEV_SUBJECT,
        "dst": scope,
    });
    let unfit = || {
        format!(
            "the --destination list must fit one development token: at most {} entries and {} \
             token characters",
            token::MAX_SCOPE,
            token::MAX_TOKEN_LENGTH
        )
    };
    let minted = token::mint(&policy.key, &claims, now).map_err(|_| unfit())?;
    token::verify(&policy.key, &minted, now).map_err(|_| unfit())?;
    Ok(minted)
}

fn is_dev_loopback(ip: IpAddr) -> bool {
    ip == IpAddr::from([127, 0, 0, 1]) || ip == IpAddr::from([0u16, 0, 0, 0, 0, 0, 0, 1])
}

fn dev_destination(value: &str) -> Result<DestinationEntry, String> {
    let parts: Vec<&str> = value.split(',').collect();
    let [host, port, connect_host, connect_port] = parts.as_slice() else {
        return Err("a development destination is host,port,numeric-host,port".into());
    };
    let target = dev_target(host, port)?;
    let connect = dev_target(connect_host, connect_port)?;
    let loopback = connect.ip().is_some_and(is_dev_loopback);
    if !loopback {
        return Err("development targets must use explicit numeric loopback overrides".into());
    }
    Ok(DestinationEntry {
        target,
        connect: Some(connect),
        allow_mail: false,
    })
}

fn dev_target(host: &str, port: &str) -> Result<Target, String> {
    canonical_destination(host, port.parse().ok())
        .map_err(|_| "a development destination has a noncanonical host or port".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct NoEnv;

    impl Environment for NoEnv {
        fn get(&self, _: &str) -> Option<String> {
            None
        }
    }

    fn parse(args: &[&str]) -> Result<ServeConfig, String> {
        let cli =
            Cli::try_parse_from(["waffle-relay"].iter().chain(args)).map_err(|e| e.to_string())?;
        let Command::Serve(serve) = cli.command;
        serve_config(&serve, &NoEnv)
    }

    #[test]
    fn dev_requires_loopback_bind_and_target() {
        let base = [
            "serve",
            "--dev",
            "--destination",
            "db.example,5432,127.0.0.1,5432",
        ];
        let config = parse(&base).unwrap();
        assert!(config.dev_token.is_some());
        assert!(config.policy.issuer.is_none());
        assert_eq!(config.listen.to_string(), "127.0.0.1:8787");
        assert!(config.policy.origins.contains(DEV_ORIGIN));
        let with = |extra: &[&str]| parse(&[&base[..], extra].concat());
        assert!(
            with(&["--listen", "0.0.0.0"])
                .unwrap_err()
                .contains("loopback")
        );
        assert!(with(&["--config", "/not/read"]).is_err());
        assert!(with(&["--port", "0"]).is_ok());
        assert!(with(&["--listen", "::1"]).is_ok());
        assert!(with(&["--port", "1", "--port", "2"]).is_err());
        let private = [
            "serve",
            "--dev",
            "--destination",
            "db.example,5432,100.64.0.1,5432",
        ];
        assert!(parse(&private).unwrap_err().contains("loopback"));
        assert!(
            parse(&["serve", "--dev"])
                .unwrap_err()
                .contains("--destination")
        );
    }

    fn dev_args(destinations: &[String]) -> Vec<&str> {
        let mut args = vec!["serve", "--dev"];
        for destination in destinations {
            args.extend(["--destination", destination.as_str()]);
        }
        args
    }

    fn unix_now() -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64
    }

    #[test]
    fn dev_mode_prepares_a_token_the_verifier_accepts() {
        let destinations: Vec<String> = (0..3)
            .map(|index| format!("db{index}.example,5432,127.0.0.1,{}", 15432 + index))
            .collect();
        let config = parse(&dev_args(&destinations)).unwrap();
        let minted = config.dev_token.as_deref().expect("a development token");
        let claims = crate::token::verify(&config.policy.key, minted, unix_now()).unwrap();
        assert_eq!(claims.sub.as_deref(), Some("local-development"));
        let mut scope: Vec<String> = claims
            .dst
            .unwrap()
            .iter()
            .map(|target| format!("{}:{}", target.host, target.port))
            .collect();
        scope.sort();
        assert_eq!(
            scope,
            ["db0.example:5432", "db1.example:5432", "db2.example:5432"]
        );
    }

    #[test]
    fn dev_scopes_that_do_not_fit_one_token_fail_before_binding() {
        // More entries than one token's scope holds.
        let many: Vec<String> = (0..129)
            .map(|index| format!("db{index}.example,5432,127.0.0.1,5432"))
            .collect();
        let error = parse(&dev_args(&many)).unwrap_err();
        assert!(error.contains("--destination"), "{error}");
        // Within the entry limit, but past the verifier's token length.
        let label = "a".repeat(60);
        let wide: Vec<String> = (0..40)
            .map(|index| format!("{index}.{label}.{label}.{label}.example,5432,127.0.0.1,5432"))
            .collect();
        let error = parse(&dev_args(&wide)).unwrap_err();
        assert!(error.contains("--destination"), "{error}");
    }

    #[test]
    fn config_mode_takes_no_development_flags() {
        assert!(parse(&["serve"]).is_err());
        assert!(parse(&["serve", "--config", "x.json", "--port", "1"]).is_err());
        assert!(parse(&["serve", "--unknown"]).is_err());
    }
}
