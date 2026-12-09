//! `waffle-relay serve --config <file>` and `waffle-relay serve --dev ...`.

use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use clap::{Args, Parser, Subcommand};
use serde_json::json;

use crate::config::{self, DEV_TOKEN_SECONDS, Environment, ServeConfig};
use crate::destination::{Target, canonical_destination};
use crate::policy::{DestinationEntry, Limits, MAX_OPEN_BYTES, MAX_WINDOW_BYTES, Policy};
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

/// One token scoped to every development destination. The verifier must accept it, and the open
/// header a client sends with it (at the largest window) must fit the protocol limit for every
/// destination, before the relay binds. A ready development relay always has a usable token.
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
            "the --destination list must fit one development token: at most {} entries, and an \
             open header of at most {MAX_OPEN_BYTES} bytes for every destination",
            token::MAX_SCOPE,
        )
    };
    let minted = token::mint(&policy.key, &claims, now).map_err(|_| unfit())?;
    token::verify(&policy.key, &minted, now).map_err(|_| unfit())?;
    let widest = scope
        .iter()
        .map(|target| open_header_bytes(&minted, target))
        .max()
        .unwrap_or_default();
    if widest > MAX_OPEN_BYTES as usize {
        return Err(unfit());
    }
    Ok(minted)
}

/// The size of the open header a client sends: `{"v":1,"token":…,"host":…,"port":…,"window":…}`,
/// at the largest window the protocol allows.
fn open_header_bytes(token: &str, target: &Target) -> usize {
    let header = json!({
        "v": 1,
        "token": token,
        "host": target.host,
        "port": target.port,
        "window": MAX_WINDOW_BYTES,
    });
    header.to_string().len()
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
        udp: false,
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

    /// A name of exactly `length` characters (at least 9), in labels of at most 60.
    fn name_of_length(tag: usize, length: usize) -> String {
        let mut name = format!("{tag:03}");
        while name.len() + 9 < length {
            let label = (length - name.len() - 9).min(60);
            name.push('.');
            name.push_str(&"a".repeat(label));
        }
        name.push_str(".example");
        name
    }

    /// A development scope whose token the verifier accepts, while the open header for its
    /// longest destination exceeds the protocol's 8,192 bytes.
    fn scope_past_the_header_limit() -> Vec<String> {
        let key = token::TokenKey::new(&[7; 32]).unwrap();
        let now = unix_now();
        let hosts = |count: usize, pad: usize| -> Vec<String> {
            let long = (0..count).map(|tag| name_of_length(tag, 253));
            long.chain([name_of_length(999, pad)]).collect()
        };
        for count in 1..token::MAX_SCOPE {
            // Skip counts whose widest variant still fits the open header.
            if header_fits(&key, now, &hosts(count, 250)) == Some(true) {
                continue;
            }
            let found = (10..=250)
                .map(|pad| hosts(count, pad))
                .find(|scope| header_fits(&key, now, scope) == Some(false));
            if let Some(scope) = found {
                return scope;
            }
        }
        panic!("no scope fits the token but not the open header");
    }

    /// `None` when the verifier rejects the scope's token; otherwise whether the open header for
    /// the first (longest) host fits the protocol limit.
    fn header_fits(key: &token::TokenKey, now: i64, hosts: &[String]) -> Option<bool> {
        let scope: Vec<_> = hosts
            .iter()
            .map(|host| json!({ "host": host, "port": 5432 }))
            .collect();
        let claims = json!({ "exp": now + DEV_TOKEN_SECONDS, "sub": DEV_SUBJECT, "dst": scope });
        let minted = token::mint(key, &claims, now).ok()?;
        token::verify(key, &minted, now).ok()?;
        let header = json!({
            "v": 1,
            "token": minted,
            "host": hosts[0],
            "port": 5432,
            "window": crate::policy::MAX_WINDOW_BYTES,
        });
        Some(header.to_string().len() <= crate::policy::MAX_OPEN_BYTES as usize)
    }

    #[test]
    fn dev_scopes_whose_open_header_does_not_fit_fail_before_binding() {
        let destinations: Vec<String> = scope_past_the_header_limit()
            .iter()
            .map(|host| format!("{host},5432,127.0.0.1,5432"))
            .collect();
        let Err(error) = parse(&dev_args(&destinations)) else {
            panic!("the relay accepted a scope whose open header cannot be sent");
        };
        assert!(error.contains("open header"), "{error}");
    }

    #[test]
    fn config_mode_takes_no_development_flags() {
        assert!(parse(&["serve"]).is_err());
        assert!(parse(&["serve", "--config", "x.json", "--port", "1"]).is_err());
        assert!(parse(&["serve", "--unknown"]).is_err());
    }
}
