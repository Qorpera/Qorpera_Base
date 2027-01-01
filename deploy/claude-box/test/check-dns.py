#!/usr/bin/env python3
"""Answers every IPv4 name with one address, on 127.0.0.53:53. Usage: check-dns.py ADDRESS"""
import socket, struct, sys

server = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
server.bind(("127.0.0.53", 53))
while True:
    query, peer = server.recvfrom(512)
    end = 12
    while query[end]:
        end += query[end] + 1
    ipv4 = struct.unpack(">H", query[end + 1:end + 3])[0] == 1
    answer = b"\xc0\x0c\x00\x01\x00\x01\x00\x00\x00\x05\x00\x04" + socket.inet_aton(sys.argv[1]) if ipv4 else b""
    server.sendto(query[:2] + b"\x81\x80\x00\x01" + struct.pack(">H", int(ipv4)) + b"\x00\x00\x00\x00"
                  + query[12:end + 5] + answer, peer)
