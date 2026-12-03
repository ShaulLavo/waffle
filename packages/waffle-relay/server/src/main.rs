use std::process::ExitCode;
use std::time::Duration;

use clap::Parser;
use tokio::signal::unix::{SignalKind, signal};
use waffle_relay_server::cli::{Cli, Command, serve_config};
use waffle_relay_server::config::ProcessEnvironment;
use waffle_relay_server::log::Logger;
use waffle_relay_server::server;

fn main() -> ExitCode {
    let cli = Cli::parse();
    let Command::Serve(args) = cli.command;
    let config = match serve_config(&args, &ProcessEnvironment) {
        Ok(config) => config,
        Err(message) => return fail(&message),
    };
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => return fail(&format!("cannot start the runtime: {error}")),
    };
    let result = runtime.block_on(serve(config));
    // Tokio writes stdout on a blocking thread, and dropping the runtime waits for blocking work.
    // A reader that stopped draining must not hold the process, so the runtime is abandoned.
    runtime.shutdown_background();
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => fail(&message),
    }
}

/// How long queued log lines get to reach stdout after the server stops.
const LOG_DRAIN: Duration = Duration::from_secs(2);

async fn serve(config: waffle_relay_server::config::ServeConfig) -> Result<(), String> {
    // Handlers are installed before the ready line, so a signal right after it is never fatal.
    let mut terminate = signal(SignalKind::terminate()).map_err(|error| error.to_string())?;
    let mut interrupt = signal(SignalKind::interrupt()).map_err(|error| error.to_string())?;
    let shutdown = async move {
        tokio::select! {
            _ = terminate.recv() => {}
            _ = interrupt.recv() => {}
        }
    };
    let (logger, writer) = Logger::start(tokio::io::stdout());
    let result = server::run(config, &logger, shutdown).await;
    drop(logger);
    let _ = tokio::time::timeout(LOG_DRAIN, writer).await;
    result
}

fn fail(message: &str) -> ExitCode {
    eprintln!("Relay startup failed: {message}");
    ExitCode::FAILURE
}
