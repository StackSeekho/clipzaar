"""SSRF guard for user-supplied stream URLs (docs/12-security.md §2, "Outbound fetching")."""

from __future__ import annotations

import ipaddress
import socket
from urllib.parse import urlparse

from clipforge.core.errors import InvalidInput


def check_public_host(url: str, *, allow_private: bool, resolve: bool = True) -> str:
    """Return the hostname, or raise if it resolves to a private/loopback/link-local/multicast address
    (unless allow_private). Unresolvable hosts raise SOURCE_UNREACHABLE."""
    host = urlparse(url).hostname
    if not host:
        raise InvalidInput("The URL has no host.", code="INVALID_URL")
    if not resolve:
        return host
    try:
        infos = socket.getaddrinfo(host, None, proto=socket.IPPROTO_TCP)
    except socket.gaierror as e:
        raise InvalidInput(f"Couldn't resolve {host}. Check the address and your connection.", code="SOURCE_UNREACHABLE", retryable=True) from e
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if (ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast or ip.is_reserved or ip.is_unspecified) and not allow_private:
            raise InvalidInput(
                f"{host} is on your local network ({ip}). Local-network streams are disabled; enable CLIPFORGE_LIVE_ALLOW_PRIVATE_NETWORK to record from devices you own on your LAN.",
                code="PRIVATE_NETWORK_BLOCKED",
            )
    return host
