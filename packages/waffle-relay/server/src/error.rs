//! The bounded relay error codes of protocol v1 (`docs/reference.md`).

use std::io;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum TcpErrorCode {
    RelayAuth,
    RelayOrigin,
    DestinationDenied,
    Limit,
    DnsFailed,
    TargetRefused,
    TargetTimeout,
    TargetUnreachable,
    Protocol,
}

impl TcpErrorCode {
    pub const ALL: [TcpErrorCode; 9] = [
        TcpErrorCode::RelayAuth,
        TcpErrorCode::RelayOrigin,
        TcpErrorCode::DestinationDenied,
        TcpErrorCode::Limit,
        TcpErrorCode::DnsFailed,
        TcpErrorCode::TargetRefused,
        TcpErrorCode::TargetTimeout,
        TcpErrorCode::TargetUnreachable,
        TcpErrorCode::Protocol,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            TcpErrorCode::RelayAuth => "relay-auth",
            TcpErrorCode::RelayOrigin => "relay-origin",
            TcpErrorCode::DestinationDenied => "destination-denied",
            TcpErrorCode::Limit => "limit",
            TcpErrorCode::DnsFailed => "dns-failed",
            TcpErrorCode::TargetRefused => "target-refused",
            TcpErrorCode::TargetTimeout => "target-timeout",
            TcpErrorCode::TargetUnreachable => "target-unreachable",
            TcpErrorCode::Protocol => "protocol",
        }
    }

    /// Classifies a failed target dial by the errno the kernel returned. The TypeScript server
    /// received `ECONNREFUSED` for an unreachable host under Bun (qualification defect B1); here
    /// the code comes straight from the socket.
    pub fn from_dial(error: &io::Error) -> TcpErrorCode {
        match error.kind() {
            io::ErrorKind::ConnectionRefused => TcpErrorCode::TargetRefused,
            io::ErrorKind::TimedOut => TcpErrorCode::TargetTimeout,
            _ => TcpErrorCode::TargetUnreachable,
        }
    }
}

impl std::fmt::Display for TcpErrorCode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dial_errors_keep_their_errno() {
        let cases = [
            (libc::ECONNREFUSED, TcpErrorCode::TargetRefused),
            (libc::ETIMEDOUT, TcpErrorCode::TargetTimeout),
            (libc::EHOSTUNREACH, TcpErrorCode::TargetUnreachable),
            (libc::ENETUNREACH, TcpErrorCode::TargetUnreachable),
        ];
        for (errno, code) in cases {
            assert_eq!(
                TcpErrorCode::from_dial(&io::Error::from_raw_os_error(errno)),
                code
            );
        }
    }
}
