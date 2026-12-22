"""Starts the browser of an app preview (src/preview-browser.ts) in a sandbox of the Linux kernel: Landlock and seccomp.

confine.py <proxy port> <profile folder> <readable paths, ':' between them> <program> [argument...]
confine.py --probe    exits with 0 when this machine can do it

What the browser runs comes from web pages, and it runs as the account Dalang runs as. Landlock lets it read programs,
libraries and fonts, write only its own profile folder, and connect over TCP only to the preview's proxy. The seccomp
filter closes what Landlock leaves open: UNIX sockets, UDP, signals to other processes, and the modes, owners and times
of files. It needs no rights and no namespaces, so it also works in a container. As root it refuses to start: root owns
too much for a sandbox to be the only wall.
"""
import ctypes
import errno
import os
import platform
import resource
import struct
import sys

CREATE_RULESET, ADD_RULE, RESTRICT_SELF = 444, 445, 446  # the same on x86-64 and arm64
RULE_PATH, RULE_PORT = 1, 2
EXECUTE, WRITE_FILE, READ_FILE, READ_DIR, TRUNCATE = 1 << 0, 1 << 1, 1 << 2, 1 << 3, 1 << 14
EVERYTHING = (1 << 15) - 1
BIND_TCP, CONNECT_TCP = 1, 2
PR_SET_SECCOMP, PR_SET_NO_NEW_PRIVS = 22, 38

# The system calls the filter looks at: their numbers on x86-64 and arm64 (None: arm64 does not have it).
MACHINES = {"x86_64": (0, 0xC000003E), "aarch64": (1, 0xC00000B7)}
NEWEST = 452  # calls added after this one do not exist for the browser; nor do the x32 ones, whose numbers are higher
REFUSED = {
    # signals
    "kill": (62, 129), "tkill": (200, 130), "tgkill": (234, 131), "rt_sigqueueinfo": (129, 138),
    "rt_tgsigqueueinfo": (297, 240), "pidfd_send_signal": (424, 424),
    # io_uring opens sockets without the calls below
    "io_uring_setup": (425, 425),
    # accepting connections: Landlock sees bind, not a listen that picks a port by itself
    "listen": (50, 201),
    # memory, queues and keys shared by all processes of the account
    "shmget": (29, 194), "shmat": (30, 196), "shmctl": (31, 195), "semget": (64, 190), "msgget": (68, 186),
    "mq_open": (240, 180), "add_key": (248, 217), "request_key": (249, 218), "keyctl": (250, 219),
    # what Landlock lets the owner of a file change by its path
    "chmod": (90, None), "fchmodat": (268, 53), "fchmodat2": (452, 452), "chown": (92, None), "lchown": (94, None),
    "fchownat": (260, 54), "setxattr": (188, 5), "lsetxattr": (189, 6), "removexattr": (197, 14),
    "lremovexattr": (198, 15), "utime": (132, None), "utimes": (235, None), "futimesat": (261, None),
}
AF_INET, AF_INET6, SOCK_STREAM, SOCK_SEQPACKET, IPPROTO_TCP, MSG_FASTOPEN = 2, 10, 1, 5, 6, 0x20000000
F_SETOWN, F_SETOWN_EX, FIOSETOWN, SIOCSPGRP = 8, 15, 0x8901, 0x8902
ANY = 0xFFFFFFFF


def low(argument):
    """Where a filter finds the low half of a system call's argument (both machines are little-endian)."""
    return 16 + 8 * argument


# Calls that depend on their arguments: (where, mask, values, whether it must be one of them or must not).
CHECKED = {
    # TCP only: Landlock knows neither UDP nor the other protocols of a stream socket (MPTCP, SCTP)
    "socket": ((41, 198), [(low(0), ANY, (AF_INET, AF_INET6), True), (low(1), 0xF, (SOCK_STREAM,), True), (low(2), ANY, (0, IPPROTO_TCP), True)]),
    # a pair of datagram sockets could still be pointed at any UNIX socket
    "socketpair": ((53, 199), [(low(1), 0xF, (SOCK_STREAM, SOCK_SEQPACKET), True)]),
    # TCP Fast Open connects without Landlock being asked
    "sendto": ((44, 206), [(low(3), MSG_FASTOPEN, (0,), True)]),
    "sendmsg": ((46, 211), [(low(2), MSG_FASTOPEN, (0,), True)]),
    "sendmmsg": ((307, 269), [(low(3), MSG_FASTOPEN, (0,), True)]),
    # signals about a file sent to a process of choice
    "fcntl": ((72, 25), [(low(1), ANY, (F_SETOWN, F_SETOWN_EX), False)]),
    "ioctl": ((16, 29), [(low(1), ANY, (FIOSETOWN, SIOCSPGRP), False)]),
    "prlimit64": ((302, 261), [(low(0), ANY, (0,), True)]),  # its own limits only
    "utimensat": ((280, 88), [(low(1), ANY, (0,), True), (low(1) + 4, ANY, (0,), True)]),  # an open file, not a path
}

libc = ctypes.CDLL(None, use_errno=True)


def syscall(number, *args):
    result = libc.syscall(ctypes.c_long(number), *args)
    if result < 0:
        raise OSError(ctypes.get_errno(), os.strerror(ctypes.get_errno()))
    return result


def version():
    try:
        return syscall(CREATE_RULESET, None, ctypes.c_size_t(0), ctypes.c_uint(1))
    except OSError:
        return 0


def seccomp_filter():
    """The filter as a program for the kernel (classic BPF). What it refuses fails with EPERM."""
    machine, audit = MACHINES[platform.machine()]
    load, equal, above, mask, give = 0x20, 0x15, 0x25, 0x54, 0x06
    allow, refuse = (give, 0, 0, 0x7FFF0000), (give, 0, 0, 0x00050000 | errno.EPERM)
    missing = (give, 0, 0, 0x00050000 | errno.ENOSYS)
    program = [(load, 0, 0, 4), (equal, 1, 0, audit), missing, (load, 0, 0, 0), (above, 0, 1, NEWEST), missing]
    for numbers in REFUSED.values():
        if numbers[machine] is not None:
            program += [(equal, 0, 1, numbers[machine]), refuse]
    for numbers, checks in CHECKED.values():
        block = []
        for where, bits, values, wanted in checks:
            block += [(load, 0, 0, where), (mask, 0, 0, bits)]
            if wanted:
                block += [(equal, len(values) - i, 0, v) for i, v in enumerate(values)] + [refuse]
            else:
                block += [step for v in values for step in ((equal, 0, 1, v), refuse)]
        block.append(allow)
        program += [(equal, 0, len(block), numbers[machine])] + block
    return program + [allow]


def filter_calls():
    program = seccomp_filter()
    code = ctypes.create_string_buffer(b"".join(struct.pack("=HBBI", *step) for step in program))
    if libc.prctl(PR_SET_SECCOMP, 2, struct.pack("@HP", len(program), ctypes.addressof(code)), 0, 0) != 0:
        sys.exit("app previews need a kernel with seccomp filters")


def give_up_rights():
    """No capability now, and none from a program it starts."""
    none = struct.pack("=6I", *[0] * 6)
    if libc.capset(struct.pack("=Ii", 0x20080522, 0), none) != 0 or libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:
        sys.exit("app previews could not give up rights")


def main():
    if os.geteuid() == 0:
        sys.exit("app previews do not run as root: run Dalang as an ordinary account")
    if platform.machine() not in MACHINES:
        sys.exit("app previews need an x86-64 or arm64 machine")
    if version() < 4:  # 4 (Linux 6.7) is the first that limits TCP connections
        sys.exit("app previews need a kernel with Landlock, Linux 6.7 or later")
    if sys.argv[1] == "--probe":
        give_up_rights()
        filter_calls()
        return
    port, profile, readable, command = int(sys.argv[1]), sys.argv[2], sys.argv[3].split(":"), sys.argv[4:]
    rules = syscall(CREATE_RULESET, struct.pack("QQ", EVERYTHING, BIND_TCP | CONNECT_TCP), ctypes.c_size_t(16), ctypes.c_uint(0))

    def allow(path, access):
        try:
            fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
        except FileNotFoundError:
            return
        if not os.path.isdir(path):
            access &= EXECUTE | WRITE_FILE | READ_FILE | TRUNCATE
        syscall(ADD_RULE, ctypes.c_int(rules), ctypes.c_int(RULE_PATH), struct.pack("=Qi", access, fd), ctypes.c_uint(0))
        os.close(fd)

    for path in readable:
        allow(path, EXECUTE | READ_FILE | READ_DIR)
    allow("/proc", READ_DIR)  # the graphics process counts its threads; what is in the files stays closed
    for device in ("/dev/null", "/dev/zero", "/dev/random", "/dev/urandom"):
        allow(device, READ_FILE | WRITE_FILE)
    allow(profile, EVERYTHING)
    syscall(ADD_RULE, ctypes.c_int(rules), ctypes.c_int(RULE_PORT), struct.pack("=QQ", CONNECT_TCP, port), ctypes.c_uint(0))
    give_up_rights()
    syscall(RESTRICT_SELF, ctypes.c_int(rules), ctypes.c_uint(0))
    os.close(rules)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    filter_calls()
    os.execv(command[0], command)


main()
