import { Buffer } from "buffer";
import fsPath from "path";
import process from "process";
import stream from "stream";

const getWindowsApi = memoize(_getWindowsApi);
const getPosixApi = memoize(_getPosixApi);

const platform = Process.platform;
const pointerSize = Process.pointerSize;
const isWindows = platform === "windows";
const usesAnsiWindowsApi = memoize(_usesAnsiWindowsApi);

const S_IFMT = 0xf000;
const S_IFREG = 0x8000;
const S_IFDIR = 0x4000;
const S_IFCHR = 0x2000;
const S_IFBLK = 0x6000;
const S_IFIFO = 0x1000;
const S_IFLNK = 0xa000;
const S_IFSOCK = 0xc000;

type ApiConstants = Record<string, number>;

const universalConstants: ApiConstants = {
    S_IFMT,
    S_IFREG,
    S_IFDIR,
    S_IFCHR,
    S_IFBLK,
    S_IFIFO,
    S_IFLNK,
    S_IFSOCK,

    S_IRWXU: 448,
    S_IRUSR: 256,
    S_IWUSR: 128,
    S_IXUSR: 64,
    S_IRWXG: 56,
    S_IRGRP: 32,
    S_IWGRP: 16,
    S_IXGRP: 8,
    S_IRWXO: 7,
    S_IROTH: 4,
    S_IWOTH: 2,
    S_IXOTH: 1,

    DT_UNKNOWN: 0,
    DT_FIFO: 1,
    DT_CHR: 2,
    DT_DIR: 4,
    DT_BLK: 6,
    DT_REG: 8,
    DT_LNK: 10,
    DT_SOCK: 12,
    DT_WHT: 14,

    F_OK: 0,
    R_OK: 4,
    W_OK: 2,
    X_OK: 1,

    COPYFILE_EXCL: 1,
    COPYFILE_FICLONE: 2,
    COPYFILE_FICLONE_FORCE: 4,
};
const platformConstants: Partial<Record<Platform, ApiConstants>> = {
    darwin: {
        O_RDONLY: 0x0,
        O_WRONLY: 0x1,
        O_RDWR: 0x2,
        O_CREAT: 0x200,
        O_EXCL: 0x800,
        O_NOCTTY: 0x20000,
        O_TRUNC: 0x400,
        O_APPEND: 0x8,
        O_DIRECTORY: 0x100000,
        O_NOFOLLOW: 0x100,
        O_SYNC: 0x80,
        O_DSYNC: 0x400000,
        O_SYMLINK: 0x200000,
        O_NONBLOCK: 0x4,
    },
    linux: {
        O_RDONLY: 0x0,
        O_WRONLY: 0x1,
        O_RDWR: 0x2,
        O_CREAT: 0x40,
        O_EXCL: 0x80,
        O_NOCTTY: 0x100,
        O_TRUNC: 0x200,
        O_APPEND: 0x400,
        O_DIRECTORY: 0x10000,
        O_NOATIME: 0x40000,
        O_NOFOLLOW: 0x20000,
        O_SYNC: 0x101000,
        O_DSYNC: 0x1000,
        O_DIRECT: 0x4000,
        O_NONBLOCK: 0x800,
    },
};
const constants = {
    ...universalConstants,
    ...platformConstants[platform]
};

const INVALID_HANDLE_VALUE = -1;

const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;

const FILE_SHARE_READ = 0x1;
const FILE_SHARE_WRITE = 0x2;
const FILE_SHARE_DELETE = 0x4;

const CREATE_ALWAYS = 2;
const OPEN_EXISTING = 3;

const FILE_WRITE_ATTRIBUTES = 0x100;

const FILE_BEGIN = 0;

const FILE_ATTRIBUTE_READONLY = 0x1;
const FILE_ATTRIBUTE_NORMAL = 0x80;
const FILE_ATTRIBUTE_DIRECTORY = 0x10;
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400;

const IO_REPARSE_TAG_MOUNT_POINT = 0xa0000003;
const IO_REPARSE_TAG_SYMLINK = 0xa000000c;

const FILE_FLAG_OVERLAPPED = 0x40000000;
const FILE_FLAG_BACKUP_SEMANTICS = 0x2000000;

const INVALID_FILE_ATTRIBUTES = 0xffffffff;
const INVALID_SET_FILE_POINTER = 0xffffffff;

const MOVEFILE_REPLACE_EXISTING = 0x1;
const MOVEFILE_COPY_ALLOWED = 0x2;

const SYMBOLIC_LINK_FLAG_DIRECTORY = 0x1;

const NO_ERROR = 0;

const ERROR_ACCESS_DENIED = 5;
const ERROR_NOT_ENOUGH_MEMORY = 8;
const ERROR_SHARING_VIOLATION = 32;
const ERROR_NOT_SUPPORTED = 50;

const WIN32_FILE_ATTRIBUTE_DATA_SIZE = 36;

const SEEK_SET = 0;
const SEEK_CUR = 1;
const SEEK_END = 2;

const EEXIST = 17;
const EINTR = 4;

type ReadStreamOptions = {
    highWaterMark?: number;
    start?: number;
    end?: number;
};

class ReadStream extends stream.Readable {
    #input: InputStream | null = null;
    #readRequest: Promise<void> | null = null;
    #remaining: number | null;

    constructor(path: string, { highWaterMark = 4 * 1024 * 1024, start = 0, end }: ReadStreamOptions = {}) {
        if (end !== undefined && start > end)
            throw new RangeError(`The value of "start" (${start}) must be <= "end" (${end})`);

        super({ highWaterMark });

        this.#remaining = (end !== undefined) ? end - start + 1 : null;

        if (isWindows) {
            const api = getWindowsApi();

            const result = api.CreateFile(
                allocWindowsString(path),
                GENERIC_READ,
                FILE_SHARE_READ,
                NULL,
                OPEN_EXISTING,
                windowsStreamFlags(),
                NULL);

            const handle = result.value;
            if (handle.equals(INVALID_HANDLE_VALUE)) {
                process.nextTick(() => {
                    this.destroy(makeWindowsError(result.lastError));
                });
                return;
            }

            const seekError = (start !== 0) ? seekWindowsFile(handle, start) : NO_ERROR;
            if (seekError !== NO_ERROR) {
                api.CloseHandle(handle);
                process.nextTick(() => {
                    this.destroy(makeWindowsError(seekError));
                });
                return;
            }

            this.#input = new Win32InputStream(handle, { autoClose: true });
        } else {
            const api = getPosixApi();

            const result = api.open(Memory.allocUtf8String(path), constants.O_RDONLY, 0);

            const fd = result.value;
            if (fd === -1) {
                process.nextTick(() => {
                    this.destroy(makePosixError(result.errno));
                });
                return;
            }

            const seekError = (start !== 0) ? seekPosixFile(fd, start) : 0;
            if (seekError !== 0) {
                api.close(fd);
                process.nextTick(() => {
                    this.destroy(makePosixError(seekError));
                });
                return;
            }

            this.#input = new UnixInputStream(fd, { autoClose: true });
        }
    }

    _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
        this.#input?.close();
        this.#input = null;

        callback(error);
    }

    _read(size: number): void {
        if (this.#readRequest !== null)
            return;

        if (this.#remaining === 0) {
            this.push(null);
            return;
        }

        const remaining = this.#remaining;
        this.#readRequest = this.#input!.read((remaining !== null) ? Math.min(size, remaining) : size)
            .then(buffer => {
                this.#readRequest = null;
                if (this.#remaining !== null)
                    this.#remaining -= buffer.byteLength;

                if (buffer.byteLength === 0) {
                    this.push(null);
                    return;
                }

                if (this.push(Buffer.from(buffer)))
                    this._read(size);
            })
            .catch(error => {
                this.#readRequest = null;
                this.destroy(error);
            });
    }

}

class WriteStream extends stream.Writable {
    #output: OutputStream | null = null;
    #writeRequest: Promise<void> | null = null;

    constructor(path: string) {
        super({
            highWaterMark: 4 * 1024 * 1024
        });

        if (isWindows) {
            const api = getWindowsApi();

            const result = api.CreateFile(
                allocWindowsString(path),
                GENERIC_WRITE,
                0,
                NULL,
                CREATE_ALWAYS,
                FILE_ATTRIBUTE_NORMAL | windowsStreamFlags(),
                NULL);

            const handle = result.value;
            if (handle.equals(INVALID_HANDLE_VALUE)) {
                process.nextTick(() => {
                    this.destroy(makeWindowsError(result.lastError));
                });
                return;
            }

            this.#output = new Win32OutputStream(handle, { autoClose: true });
        } else {
            const api = getPosixApi();

            const pathStr = Memory.allocUtf8String(path);
            const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC;
            const mode = constants.S_IRUSR | constants.S_IWUSR | constants.S_IRGRP | constants.S_IROTH;
            const result = api.open(pathStr, flags, mode);

            const fd = result.value;
            if (fd === -1) {
                process.nextTick(() => {
                    this.destroy(makePosixError(result.errno));
                });
                return;
            }

            this.#output = new UnixOutputStream(fd, { autoClose: true });
        }
    }

    _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
        this.#output?.close();
        this.#output = null;

        callback(error);
    }

    _write(chunk: any, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
        if (this.#writeRequest !== null)
            return;

        this.#writeRequest = this.#output!.writeAll(chunk)
            .then(size => {
                this.#writeRequest = null;

                callback();
            })
            .catch(error => {
                this.#writeRequest = null;

                callback(error);
            });
    }
}

interface PlatformBackend {
    enumerateDirectoryEntries(path: string, callback: (entry: NativePointer) => void): void;
    readFileSync(path: string, options?: ReadFileOptions): string | Buffer;
    readlinkSync(path: string): string;
    rmdirSync(path: string): void;
    unlinkSync(path: string): void;
    statSync(path: string): Stats;
    lstatSync(path: string): Stats;
    mkdirSync(path: string, mode: number): void;
    renameSync(oldPath: string, newPath: string): void;
    chmodSync(path: string, mode: number): void;
    chownSync(path: string, uid: number, gid: number): void;
    utimesSync(path: string, atime: Date, mtime: Date): void;
    realpathSync(path: string): string;
    symlinkSync(target: string, path: string, type: SymlinkType | null): void;
    truncateSync(path: string, length: number): void;
    copyFileSync(src: string, dest: string, mode: number): void;
    accessSync(path: string, mode: number): void;
}

type SymlinkType = "file" | "dir" | "junction";

const windowsBackend: PlatformBackend = {
    enumerateDirectoryEntries(path: string, callback: (entry: NativePointer) => void): void {
        const separator = path.endsWith("\\") ? "" : "\\";
        enumerateWindowsDirectoryEntriesMatching(path + separator + "*", callback);
    },

    readFileSync(path: string, options: ReadFileOptions = {}): string | Buffer {
        if (typeof options === "string")
            options = { encoding: options };
        const { encoding = null } = options;

        const { CreateFile, GetFileSizeEx, ReadFile, CloseHandle } = getWindowsApi();

        const createRes = CreateFile(
            allocWindowsString(path),
            GENERIC_READ,
            FILE_SHARE_READ,
            NULL,
            OPEN_EXISTING,
            0,
            NULL);
        const handle = createRes.value;
        if (handle.equals(INVALID_HANDLE_VALUE))
            throwWindowsError(createRes.lastError);

        try {
            const scratchBuf = Memory.alloc(8);

            const fileSizeBuf = scratchBuf;
            const getRes = GetFileSizeEx(handle, fileSizeBuf);
            if (getRes.value === 0)
                throwWindowsError(getRes.lastError);
            const fileSize = fileSizeBuf.readU64().valueOf();

            const buf = Memory.alloc(fileSize);

            const numBytesReadBuf = scratchBuf;
            const readRes = ReadFile(handle, buf, fileSize, numBytesReadBuf, NULL);
            if (readRes.value === 0)
                throwWindowsError(readRes.lastError);
            const n = numBytesReadBuf.readU32();

            if (n !== fileSize)
                throw new Error("Short read");

            return parseReadFileResult(buf, fileSize, encoding);
        } finally {
            CloseHandle(handle);
        }
    },

    readlinkSync(path: string): string {
        if (usesAnsiWindowsApi())
            throwWindowsError(ERROR_NOT_SUPPORTED);

        return finalWindowsPath(path);
    },

    rmdirSync(path: string): void {
        const result = getWindowsApi().RemoveDirectory(allocWindowsString(path));
        if (result.value === 0)
            throwWindowsError(result.lastError);
    },

    unlinkSync(path: string): void {
        const result = getWindowsApi().DeleteFile(allocWindowsString(path));
        if (result.value === 0)
            throwWindowsError(result.lastError);
    },

    statSync(path: string): Stats {
        const s = windowsBackend.lstatSync(path);
        if (!s.isSymbolicLink())
            return s;

        const target = windowsBackend.readlinkSync(path);
        return windowsBackend.lstatSync(target);
    },

    lstatSync(path: string): Stats {
        if (usesAnsiWindowsApi())
            return makeStatsProxy(path, isWindowsDriveRoot(path) ? windowsDirectoryAttributes() : findWindowsFileAttributes(path));

        const getFileExInfoStandard = 0;
        const buf = Memory.alloc(WIN32_FILE_ATTRIBUTE_DATA_SIZE);
        const result = getWindowsApi().GetFileAttributesEx(allocWindowsString(path), getFileExInfoStandard, buf);
        if (result.value === 0) {
            if (result.lastError === ERROR_SHARING_VIOLATION)
                return makeStatsProxy(path, findWindowsFileAttributes(path));
            throwWindowsError(result.lastError);
        }
        return makeStatsProxy(path, buf);
    },

    mkdirSync(path: string, mode: number): void {
        const result = getWindowsApi().CreateDirectory(allocWindowsString(path), NULL);
        if (result.value === 0)
            throwWindowsError(result.lastError);
    },

    renameSync(oldPath: string, newPath: string): void {
        const { MoveFileEx, MoveFile, DeleteFile } = getWindowsApi();

        if (usesAnsiWindowsApi()) {
            DeleteFile(allocWindowsString(newPath));
            const result = MoveFile(allocWindowsString(oldPath), allocWindowsString(newPath));
            if (result.value === 0)
                throwWindowsError(result.lastError);
            return;
        }

        const result = MoveFileEx(allocWindowsString(oldPath), allocWindowsString(newPath),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_COPY_ALLOWED);
        if (result.value === 0)
            throwWindowsError(result.lastError);
    },

    chmodSync(path: string, mode: number): void {
        const attributes = getWindowsFileAttributes(path);
        const newAttributes = ((mode & constants.S_IWUSR) !== 0)
            ? attributes & ~FILE_ATTRIBUTE_READONLY
            : attributes | FILE_ATTRIBUTE_READONLY;
        if (newAttributes === attributes)
            return;

        const result = getWindowsApi().SetFileAttributes(allocWindowsString(path), newAttributes);
        if (result.value === 0)
            throwWindowsError(result.lastError);
    },

    chownSync(path: string, uid: number, gid: number): void {
    },

    utimesSync(path: string, atime: Date, mtime: Date): void {
        const { CreateFile, SetFileTime, CloseHandle } = getWindowsApi();

        const ansi = usesAnsiWindowsApi();
        const createRes = CreateFile(
            allocWindowsString(path),
            ansi ? GENERIC_WRITE : FILE_WRITE_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            NULL,
            OPEN_EXISTING,
            ansi ? 0 : FILE_FLAG_BACKUP_SEMANTICS,
            NULL);
        const handle = createRes.value;
        if (handle.equals(INVALID_HANDLE_VALUE))
            throwWindowsError(createRes.lastError);

        try {
            const setRes = SetFileTime(handle, NULL, allocWindowsFileTime(atime), allocWindowsFileTime(mtime));
            if (setRes.value === 0)
                throwWindowsError(setRes.lastError);
        } finally {
            CloseHandle(handle);
        }
    },

    realpathSync(path: string): string {
        if (!usesAnsiWindowsApi())
            return finalWindowsPath(path);

        getWindowsFileAttributes(path);

        const { GetFullPathName } = getWindowsApi();
        const pathStr = allocWindowsString(path);
        let maxLength = 256;
        while (true) {
            const buf = Memory.alloc(maxLength);
            const { value, lastError } = GetFullPathName(pathStr, maxLength, buf, NULL);
            if (value === 0)
                throwWindowsError(lastError);
            if (value >= maxLength) {
                maxLength = value + 1;
                continue;
            }
            return readWindowsString(buf);
        }
    },

    symlinkSync(target: string, path: string, type: SymlinkType | null): void {
        const { CreateSymbolicLink } = getWindowsApi();
        if (CreateSymbolicLink === null)
            throwWindowsError(ERROR_NOT_SUPPORTED);

        const flags = (type === "dir" || type === "junction") ? SYMBOLIC_LINK_FLAG_DIRECTORY : 0;
        const result = CreateSymbolicLink(allocWindowsString(path), allocWindowsString(target), flags);
        if (result.value === 0)
            throwWindowsError(result.lastError);
    },

    truncateSync(path: string, length: number): void {
        const { CreateFile, SetEndOfFile, CloseHandle } = getWindowsApi();

        const createRes = CreateFile(
            allocWindowsString(path),
            GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            NULL,
            OPEN_EXISTING,
            0,
            NULL);
        const handle = createRes.value;
        if (handle.equals(INVALID_HANDLE_VALUE))
            throwWindowsError(createRes.lastError);

        try {
            const seekError = seekWindowsFile(handle, length);
            if (seekError !== NO_ERROR)
                throwWindowsError(seekError);

            const endRes = SetEndOfFile(handle);
            if (endRes.value === 0)
                throwWindowsError(endRes.lastError);
        } finally {
            CloseHandle(handle);
        }
    },

    copyFileSync(src: string, dest: string, mode: number): void {
        const failIfExists = ((mode & constants.COPYFILE_EXCL) !== 0) ? 1 : 0;
        const result = getWindowsApi().CopyFile(allocWindowsString(src), allocWindowsString(dest), failIfExists);
        if (result.value === 0)
            throwWindowsError(result.lastError);
    },

    accessSync(path: string, mode: number): void {
        const attributes = getWindowsFileAttributes(path);
        const isReadOnlyFile = (attributes & (FILE_ATTRIBUTE_READONLY | FILE_ATTRIBUTE_DIRECTORY)) === FILE_ATTRIBUTE_READONLY;
        if ((mode & constants.W_OK) !== 0 && isReadOnlyFile)
            throwWindowsError(ERROR_ACCESS_DENIED);
    },
};

function finalWindowsPath(path: string): string {
    const { CreateFile, GetFinalPathNameByHandle, CloseHandle } = getWindowsApi();

    const createRes = CreateFile(
        allocWindowsString(path),
        0,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS,
        NULL);
    const handle = createRes.value;
    if (handle.equals(INVALID_HANDLE_VALUE))
        throwWindowsError(createRes.lastError);

    try {
        let maxLength = 256;
        while (true) {
            const buf = Memory.alloc(maxLength * 2);

            const { value, lastError } = GetFinalPathNameByHandle(handle, buf, maxLength, 0);
            if (value === 0)
                throwWindowsError(lastError);
            if (lastError === ERROR_NOT_ENOUGH_MEMORY) {
                maxLength *= 2;
                continue;
            }

            return readWindowsString(buf).substring(4);
        }
    } finally {
        CloseHandle(handle);
    }
}

function seekWindowsFile(handle: NativePointer, offset: number): number {
    const distanceHigh = Memory.alloc(4);
    distanceHigh.writeS32(Math.floor(offset / 0x100000000));
    const result = getWindowsApi().SetFilePointer(handle, offset >>> 0, distanceHigh, FILE_BEGIN);
    return (result.value === INVALID_SET_FILE_POINTER) ? result.lastError : NO_ERROR;
}

function getWindowsFileAttributes(path: string): number {
    const result = getWindowsApi().GetFileAttributes(allocWindowsString(path));
    if (result.value === INVALID_FILE_ATTRIBUTES)
        throwWindowsError(result.lastError);
    return result.value;
}

function allocWindowsFileTime(date: Date): NativePointer {
    const ticksPerMillisecond = 10000n;
    const millisecondsFromWindowsToUnixEpoch = 11644473600000n;
    const fileTime = (BigInt(date.getTime()) + millisecondsFromWindowsToUnixEpoch) * ticksPerMillisecond;
    const buf = Memory.alloc(8);
    buf.writeU64(uint64(fileTime.toString()));
    return buf;
}

function findWindowsFileAttributes(path: string): NativePointer {
    let fileAttributeData: NativePointer;
    enumerateWindowsDirectoryEntriesMatching(path, findData => {
        fileAttributeData = fileAttributeDataLeading(findData);
    });
    return fileAttributeData!;
}

function fileAttributeDataLeading(findData: NativePointer): NativePointer {
    return Memory.dup(findData, WIN32_FILE_ATTRIBUTE_DATA_SIZE);
}

function windowsDirectoryAttributes(): NativePointer {
    const data = Memory.alloc(WIN32_FILE_ATTRIBUTE_DATA_SIZE);
    data.writeU32(FILE_ATTRIBUTE_DIRECTORY);
    return data;
}

function isWindowsDriveRoot(path: string): boolean {
    return /^[A-Za-z]:\\?$/.test(path);
}

function enumerateWindowsDirectoryEntriesMatching(filename: string, callback: (entry: NativePointer) => void): void {
    const { FindFirstFile, FindNextFile, FindClose } = getWindowsApi();

    const data = Memory.alloc(592);

    const result = FindFirstFile(allocWindowsString(filename), data);
    const handle = result.value;
    if (handle.equals(INVALID_HANDLE_VALUE))
        throwWindowsError(result.lastError);

    try {
        do {
            callback(data);
        } while (FindNextFile(handle, data) !== 0);
    } finally {
        FindClose(handle);
    }
}

const posixBackend: PlatformBackend = {
    enumerateDirectoryEntries(path: string, callback: (entry: NativePointer) => void): void {
        const { opendir, opendir$INODE64, closedir, readdir, readdir$INODE64 } = getPosixApi();

        const opendirImpl = opendir$INODE64 || opendir;
        const readdirImpl = readdir$INODE64 || readdir;

        const dir = opendirImpl(Memory.allocUtf8String(path));
        const dirHandle = dir.value;
        if (dirHandle.isNull())
            throwPosixError(dir.errno);

        try {
            let entry;
            while (!((entry = readdirImpl(dirHandle)).isNull())) {
                callback(entry);
            }
        } finally {
            closedir(dirHandle);
        }
    },

    readFileSync(path: string, options: ReadFileOptions = {}): string | Buffer {
        if (typeof options === "string")
            options = { encoding: options };
        const { encoding = null } = options;

        const { open, close, lseek, read } = getPosixApi();

        const openResult = open(Memory.allocUtf8String(path), constants.O_RDONLY, 0);
        const fd = openResult.value;
        if (fd === -1)
            throwPosixError(openResult.errno);

        try {
            const fileSize = lseek(fd, 0, SEEK_END).value.valueOf();

            lseek(fd, 0, SEEK_SET);

            const buf = Memory.alloc(fileSize);
            let readResult, n, readFailed;
            do {
                readResult = read(fd, buf, fileSize);
                n = readResult.value.valueOf();
                readFailed = n === -1;
            } while (readFailed && readResult.errno === EINTR);

            if (readFailed)
                throwPosixError(readResult.errno);

            if (n !== fileSize.valueOf())
                throw new Error("Short read");

            return parseReadFileResult(buf, fileSize, encoding);
        } finally {
            close(fd);
        }
    },

    readlinkSync(path: string): string {
        const pathStr = Memory.allocUtf8String(path);
        const { readlink } = getPosixApi();

        let capacity = 256;
        while (true) {
            const buf = Memory.alloc(capacity);

            const result = readlink(pathStr, buf, capacity);
            const n = result.value.valueOf();
            if (n === -1)
                throwPosixError(result.errno);

            if (n < capacity)
                return buf.readUtf8String(n)!;

            capacity *= 2;
        }
    },

    rmdirSync(path: string): void {
        const result = getPosixApi().rmdir(Memory.allocUtf8String(path));
        if (result.value === -1)
            throwPosixError(result.errno);
    },

    unlinkSync(path: string): void {
        const result = getPosixApi().unlink(Memory.allocUtf8String(path));
        if (result.value === -1)
            throwPosixError(result.errno);
    },

    statSync(path: string): Stats {
        return performStatPosix(getStatSpec()._stat!, path);
    },

    lstatSync(path: string): Stats {
        return performStatPosix(getStatSpec()._lstat!, path);
    },

    mkdirSync(path: string, mode: number): void {
        const result = getPosixApi().mkdir(Memory.allocUtf8String(path), mode);
        if (result.value === -1)
            throwPosixError(result.errno);
    },

    renameSync(oldPath: string, newPath: string): void {
        const result = getPosixApi().rename(Memory.allocUtf8String(oldPath), Memory.allocUtf8String(newPath));
        if (result.value === -1)
            throwPosixError(result.errno);
    },

    chmodSync(path: string, mode: number): void {
        const result = getPosixApi().chmod(Memory.allocUtf8String(path), mode);
        if (result.value === -1)
            throwPosixError(result.errno);
    },

    chownSync(path: string, uid: number, gid: number): void {
        const result = getPosixApi().chown(Memory.allocUtf8String(path), uid, gid);
        if (result.value === -1)
            throwPosixError(result.errno);
    },

    utimesSync(path: string, atime: Date, mtime: Date): void {
        const timevalSize = 2 * pointerSize;
        const times = Memory.alloc(2 * timevalSize);
        writeTimeval(times, 0, atime);
        writeTimeval(times, timevalSize, mtime);

        const result = getPosixApi().utimes(Memory.allocUtf8String(path), times);
        if (result.value === -1)
            throwPosixError(result.errno);
    },

    realpathSync(path: string): string {
        const { realpath, free } = getPosixApi();

        const result = realpath(Memory.allocUtf8String(path), NULL);
        const resolved = result.value;
        if (resolved.isNull())
            throwPosixError(result.errno);

        try {
            return resolved.readUtf8String()!;
        } finally {
            free(resolved);
        }
    },

    symlinkSync(target: string, path: string, type: SymlinkType | null): void {
        const result = getPosixApi().symlink(Memory.allocUtf8String(target), Memory.allocUtf8String(path));
        if (result.value === -1)
            throwPosixError(result.errno);
    },

    truncateSync(path: string, length: number): void {
        const result = getPosixApi().truncate(Memory.allocUtf8String(path), length);
        if (result.value === -1)
            throwPosixError(result.errno);
    },

    copyFileSync(src: string, dest: string, mode: number): void {
        if ((mode & constants.COPYFILE_EXCL) !== 0 && existsSync(dest))
            throwPosixError(EEXIST);

        const { mode: srcMode } = posixBackend.statSync(src);
        writeFileWithMode(dest, posixBackend.readFileSync(src) as Buffer, {}, "wb");
        posixBackend.chmodSync(dest, srcMode & 0o7777);
    },

    accessSync(path: string, mode: number): void {
        const result = getPosixApi().access(Memory.allocUtf8String(path), mode);
        if (result.value === -1)
            throwPosixError(result.errno);
    },
};

function seekPosixFile(fd: number, offset: number): number {
    const result = getPosixApi().lseek(fd, offset, SEEK_SET);
    return (result.value.valueOf() === -1) ? result.errno : 0;
}

function writeTimeval(base: NativePointer, offset: number, date: Date): void {
    const milliseconds = date.getTime();
    const seconds = Math.floor(milliseconds / 1000);
    const microseconds = (milliseconds - (seconds * 1000)) * 1000;
    if (pointerSize === 8) {
        base.writeS64(seconds, offset);
        base.writeS64(microseconds, offset + 8);
    } else {
        base.writeS32(seconds, offset);
        base.writeS32(microseconds, offset + 4);
    }
}

function writeFileSync(path: string, data: string | NodeJS.ArrayBufferView, options: WriteFileOptions = {}): void {
    writeFileWithMode(path, data, options, "wb");
}

function appendFileSync(path: string, data: string | NodeJS.ArrayBufferView, options: WriteFileOptions = {}): void {
    writeFileWithMode(path, data, options, "ab");
}

function writeFileWithMode(path: string, data: string | NodeJS.ArrayBufferView, options: WriteFileOptions, mode: string): void {
    if (typeof options === "string")
        options = { encoding: options };
    const { encoding = null } = options;

    let rawData: string | ArrayBuffer;
    if (typeof data === "string") {
        if (encoding !== null && !encodingIsUtf8(encoding))
            rawData = arrayBufferOf(Buffer.from(data, encoding));
        else
            rawData = data;
    } else {
        rawData = arrayBufferOf(data);
    }

    const file = new File(path, mode);
    try {
        file.write(rawData);
    } finally {
        file.close();
    }
}

function arrayBufferOf(view: NodeJS.ArrayBufferView): ArrayBuffer {
    return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
}

type ReadFileOptions = BufferEncoding | { encoding?: BufferEncoding; };
type WriteFileOptions = BufferEncoding | { encoding?: BufferEncoding; };

type PosixStatImpl = (path: NativePointer, buf: NativePointer) => UnixSystemFunctionResult<number>;

function performStatPosix(impl: PosixStatImpl, path: string): Stats {
    const buf = Memory.alloc(statBufSize);
    const result = impl(Memory.allocUtf8String(path), buf);
    if (result.value !== 0)
        throwPosixError(result.errno);
    return makeStatsProxy(path, buf);
}

function parseReadFileResult(buf: NativePointer, fileSize: number, encoding: BufferEncoding | null): string | Buffer {
    if (encodingIsUtf8(encoding))
        return buf.readUtf8String(fileSize)!;

    const value = Buffer.from(buf.readByteArray(fileSize)!);
    if (encoding !== null)
        return value.toString(encoding);

    return value;
}

function encodingIsUtf8(encoding: string | null): boolean {
    return encoding === "utf8" || encoding === "utf-8";
}

const backend: PlatformBackend = isWindows ? windowsBackend : posixBackend;

const {
    enumerateDirectoryEntries,
    readFileSync,
    readlinkSync,
    rmdirSync,
    unlinkSync,
    statSync,
    lstatSync,
    renameSync,
    chownSync,
    utimesSync,
    realpathSync,
} = backend;

type MkdirOptions = number | {
    recursive?: boolean;
    mode?: number;
};

function mkdirSync(path: string, options: MkdirOptions = {}): void {
    if (typeof options === "number")
        options = { mode: options };
    const { recursive = false, mode = 0o777 } = options;

    if (recursive)
        makeDirectoryTree(path, mode);
    else
        backend.mkdirSync(path, mode);
}

function makeDirectoryTree(path: string, mode: number): void {
    if (directoryExists(path))
        return;

    const parent = parentDirectory(path);
    if (parent !== path)
        makeDirectoryTree(parent, mode);

    backend.mkdirSync(path, mode);
}

function directoryExists(path: string): boolean {
    try {
        return statSync(path).isDirectory();
    } catch (e) {
        return false;
    }
}

function parentDirectory(path: string): string {
    const separators = isWindows ? /[\\/]/ : /\//;
    let end = path.length;
    while (end > 1 && separators.test(path[end - 1]))
        end--;
    let cut = end - 1;
    while (cut >= 0 && !separators.test(path[cut]))
        cut--;
    if (cut < 0)
        return path;
    if (cut === 0)
        return path[0];
    const parent = path.substring(0, cut);
    return parent.endsWith(":") ? parent + path[cut] : parent;
}

function chmodSync(path: string, mode: number | string): void {
    backend.chmodSync(path, parseMode(mode));
}

function parseMode(mode: number | string): number {
    return (typeof mode === "string") ? parseInt(mode, 8) : mode;
}

function symlinkSync(target: string, path: string, type: SymlinkType | null = null): void {
    backend.symlinkSync(target, path, type);
}

function truncateSync(path: string, length: number = 0): void {
    backend.truncateSync(path, length);
}

function copyFileSync(src: string, dest: string, mode: number = 0): void {
    backend.copyFileSync(src, dest, mode);
}

function accessSync(path: string, mode: number = constants.F_OK): void {
    backend.accessSync(path, mode);
}

function existsSync(path: string): boolean {
    try {
        backend.accessSync(path, constants.F_OK);
        return true;
    } catch (e) {
        return false;
    }
}

interface DirentSpec {
    d_name: DirentFieldSpec<string>;
    d_type: DirentFieldSpec<number>;
    atime?: DirentFieldSpec<Date>;
    mtime?: DirentFieldSpec<Date>;
    ctime?: DirentFieldSpec<Date>;
    size?: DirentFieldSpec<UInt64>;
}

type DirentFieldName = keyof DirentSpec;
type DirentExtraName = keyof Omit<DirentSpec, "d_name" | "d_type">;

type DirentFieldSpec<T> = [
    offset: number,
    read: "Utf8String" | "Utf16String" | "U8" | FieldReader<T>
];

type FieldReader<T> = (base: NativePointer, offset: number, path?: string) => T;

const direntSpecs: { [abi: string]: DirentSpec; } = {
    "windows": {
        "d_name": [44, readWindowsFileName],
        "d_type": [0, readWindowsFileAttributes],
        "atime": [12, readWindowsFileTime],
        "mtime": [20, readWindowsFileTime],
        "ctime": [4, readWindowsFileTime],
        "size": [28, readWindowsFileSize],
    },
    "linux-32": {
        "d_name": [11, "Utf8String"],
        "d_type": [10, "U8"]
    },
    "linux-64": {
        "d_name": [19, "Utf8String"],
        "d_type": [18, "U8"]
    },
    "darwin-32": {
        "d_name": [21, "Utf8String"],
        "d_type": [20, "U8"]
    },
    "darwin-64": {
        "d_name": [21, "Utf8String"],
        "d_type": [20, "U8"]
    }
};

const direntSpec = isWindows ? direntSpecs.windows : direntSpecs[`${platform}-${pointerSize * 8}`];

function readdirSync(path: string): string[] {
    const entries: string[] = [];
    enumerateDirectoryEntries(path, entry => {
        const name = readDirentField(entry, "d_name");
        if (isCurrentOrParentDirectory(name))
            return;
        entries.push(name);
    });
    return entries;
}

function list(path: string): DirectoryEntry[] {
    const extraFieldNames = Object.keys(direntSpec).filter(k => !k.startsWith("d_")) as DirentExtraName[];

    const entries: DirectoryEntry[] = [];
    enumerateDirectoryEntries(path, entry => {
        const name = readDirentField(entry, "d_name");
        if (isCurrentOrParentDirectory(name))
            return;
        const type = readDirentField(entry, "d_type", fsPath.join(path, name));

        const extras: Partial<DirectoryEntry> = {};
        for (const f of extraFieldNames)
            extras[f] = readDirentField(entry, f);

        entries.push({
            name,
            type,
            ...extras
        });
    });
    return entries;
}

function isCurrentOrParentDirectory(name: string): boolean {
    return name === "." || name === "..";
}

export interface DirectoryEntry {
    name: string;
    type: number;
    atime?: Date;
    mtime?: Date;
    ctime?: Date;
    size?: number;
}

function readDirentField<T>(entry: NativePointer, name: DirentFieldName, ...args: any[]) {
    const fieldSpec = direntSpec[name] as DirentFieldSpec<T>;
    const [offset, type] = fieldSpec;

    const read: FieldReader<any> = (typeof type === "string") ? primitiveFieldReaders[type] : type;

    const value = read(entry, offset, ...args);
    if (value instanceof Int64 || value instanceof UInt64)
        return value.valueOf();

    return value;
}

interface StatSpec {
    size: number;

    fields: {
        dev: StatFieldSpec<number>;
        mode: StatFieldSpec<number>;
        nlink: StatFieldSpec<number>;
        ino: StatFieldSpec<number>;
        uid: StatFieldSpec<number>;
        gid: StatFieldSpec<number>;
        rdev: StatFieldSpec<number>;
        atime: StatFieldSpec<Date>;
        mtime: StatFieldSpec<Date>;
        ctime: StatFieldSpec<Date>;
        birthtime?: StatFieldSpec<Date>;
        size: StatFieldSpec<number | UInt64>;
        blocks: StatFieldSpec<number | UInt64>;
        blksize: StatFieldSpec<number>;
    };

    _stat?: PosixStatImpl;
    _lstat?: PosixStatImpl;
}

type StatFieldSpec<T> = [
    offset: number,
    read: "U16" | "S32" | "U32" | "S64" | "U64" | FieldReader<T>
];

const statFields = new Set([
    "dev",
    "mode",
    "nlink",
    "uid",
    "gid",
    "rdev",
    "blksize",
    "ino",
    "size",
    "blocks",
    "atimeMs",
    "mtimeMs",
    "ctimeMs",
    "birthtimeMs",
    "atime",
    "mtime",
    "ctime",
    "birthtime",
]);
const statSpecGenericLinux32: StatSpec = {
    size: 88,
    fields: {
        "dev": [0, "U64"],
        "mode": [16, "U32"],
        "nlink": [20, "U32"],
        "ino": [12, "U32"],
        "uid": [24, "U32"],
        "gid": [28, "U32"],
        "rdev": [32, "U64"],
        "atime": [56, readTimespec32],
        "mtime": [64, readTimespec32],
        "ctime": [72, readTimespec32],
        "size": [44, "S32"],
        "blocks": [52, "S32"],
        "blksize": [48, "S32"],
    }
};
const statSpecs: { [abi: string]: StatSpec; } = {
    "windows": {
        size: 36,
        fields: {
            "dev": [0, returnZero],
            "mode": [0, readWindowsFileAttributes],
            "nlink": [0, returnOne],
            "ino": [0, returnZero],
            "uid": [0, returnZero],
            "gid": [0, returnZero],
            "rdev": [0, returnZero],
            "atime": [12, readWindowsFileTime],
            "mtime": [20, readWindowsFileTime],
            "ctime": [20, readWindowsFileTime],
            "birthtime": [4, readWindowsFileTime],
            "size": [28, readWindowsFileSize],
            "blocks": [28, readWindowsFileSize],
            "blksize": [0, returnOne],
        },
    },
    "darwin-32": {
        size: 108,
        fields: {
            "dev": [0, "S32"],
            "mode": [4, "U16"],
            "nlink": [6, "U16"],
            "ino": [8, "U64"],
            "uid": [16, "U32"],
            "gid": [20, "U32"],
            "rdev": [24, "S32"],
            "atime": [28, readTimespec32],
            "mtime": [36, readTimespec32],
            "ctime": [44, readTimespec32],
            "birthtime": [52, readTimespec32],
            "size": [60, "S64"],
            "blocks": [68, "S64"],
            "blksize": [76, "S32"],
        }
    },
    "darwin-64": {
        size: 144,
        fields: {
            "dev": [0, "S32"],
            "mode": [4, "U16"],
            "nlink": [6, "U16"],
            "ino": [8, "U64"],
            "uid": [16, "U32"],
            "gid": [20, "U32"],
            "rdev": [24, "S32"],
            "atime": [32, readTimespec64],
            "mtime": [48, readTimespec64],
            "ctime": [64, readTimespec64],
            "birthtime": [80, readTimespec64],
            "size": [96, "S64"],
            "blocks": [104, "S64"],
            "blksize": [112, "S32"],
        }
    },
    "linux-ia32": statSpecGenericLinux32,
    "linux-ia32-stat64": {
        size: 96,
        fields: {
            "dev": [0, "U64"],
            "mode": [16, "U32"],
            "nlink": [20, "U32"],
            "ino": [88, "U64"],
            "uid": [24, "U32"],
            "gid": [28, "U32"],
            "rdev": [32, "U64"],
            "atime": [64, readTimespec32],
            "mtime": [72, readTimespec32],
            "ctime": [80, readTimespec32],
            "size": [44, "S64"],
            "blocks": [56, "S64"],
            "blksize": [52, "S32"],
        },
    },
    "linux-x64": {
        size: 144,
        fields: {
            "dev": [0, "U64"],
            "mode": [24, "U32"],
            "nlink": [16, "U64"],
            "ino": [8, "U64"],
            "uid": [28, "U32"],
            "gid": [32, "U32"],
            "rdev": [40, "U64"],
            "atime": [72, readTimespec64],
            "mtime": [88, readTimespec64],
            "ctime": [104, readTimespec64],
            "size": [48, "S64"],
            "blocks": [64, "S64"],
            "blksize": [56, "S64"],
        },
    },
    "linux-arm": statSpecGenericLinux32,
    "linux-arm-stat64": {
        size: 104,
        fields: {
            "dev": [0, "U64"],
            "mode": [16, "U32"],
            "nlink": [20, "U32"],
            "ino": [96, "U64"],
            "uid": [24, "U32"],
            "gid": [28, "U32"],
            "rdev": [32, "U64"],
            "atime": [72, readTimespec32],
            "mtime": [80, readTimespec32],
            "ctime": [88, readTimespec32],
            "size": [48, "S64"],
            "blocks": [64, "S64"],
            "blksize": [56, "S32"],
        }
    },
    "linux-arm64": {
        size: 128,
        fields: {
            "dev": [0, "U64"],
            "mode": [16, "U32"],
            "nlink": [20, "U32"],
            "ino": [8, "U64"],
            "uid": [24, "U32"],
            "gid": [28, "U32"],
            "rdev": [32, "U64"],
            "atime": [72, readTimespec64],
            "mtime": [88, readTimespec64],
            "ctime": [104, readTimespec64],
            "size": [48, "S64"],
            "blocks": [64, "S64"],
            "blksize": [56, "S32"],
        },
    },
};
const linuxStatVersions: { [arch in Architecture]: number; } = {
    ia32: 3,
    x64: 1,
    arm: 3,
    arm64: 0,
    mips: 3,
};
const STAT_VER_LINUX = linuxStatVersions[Process.arch];
let cachedStatSpec: StatSpec | null = null;
const statBufSize = 256;

function getStatSpec(): StatSpec {
    if (cachedStatSpec !== null)
        return cachedStatSpec;

    let statSpec;
    if (isWindows) {
        statSpec = statSpecs.windows;
    } else {
        const api = getPosixApi();
        const stat64Impl = api.stat64 ?? api.__xstat64;

        let platformId: string;
        if (platform === "darwin") {
            platformId = `darwin-${pointerSize * 8}`;
        } else {
            platformId = `${platform}-${Process.arch}`;
            if (pointerSize === 4 && stat64Impl !== undefined) {
                platformId += "-stat64";
            }
        }

        statSpec = statSpecs[platformId];
        if (statSpec === undefined)
            throw new Error("Current OS/arch combo is not yet supported; please open a PR");

        statSpec._stat = stat64Impl ?? api.stat;
        statSpec._lstat = api.lstat64 ?? api.__lxstat64 ?? api.lstat;
    }

    cachedStatSpec = statSpec;

    return statSpec;
}

class Stats {
    dev!: number;
    mode!: number;
    nlink!: number;
    uid!: number;
    gid!: number;
    rdev!: number;
    blksize!: number;
    ino!: number;
    size!: number;
    blocks!: number;
    atimeMs!: number;
    mtimeMs!: number;
    ctimeMs!: number;
    birthtimeMs!: number;
    atime!: Date;
    mtime!: Date;
    ctime!: Date;
    birthtime!: Date;

    buffer!: NativePointer;

    isFile() {
        return (this.mode & S_IFMT) === S_IFREG;
    }

    isDirectory() {
        return (this.mode & S_IFMT) === S_IFDIR;
    }

    isCharacterDevice() {
        return (this.mode & S_IFMT) === S_IFCHR;
    }

    isBlockDevice() {
        return (this.mode & S_IFMT) === S_IFBLK;
    }

    isFIFO() {
        return (this.mode & S_IFMT) === S_IFIFO;
    }

    isSymbolicLink() {
        return (this.mode & S_IFMT) === S_IFLNK;
    }

    isSocket() {
        return (this.mode & S_IFMT) === S_IFSOCK;
    }
}

function makeStatsProxy(path: string, buf: NativePointer): Stats {
    return new Proxy(new Stats(), {
        has(target, property) {
            if (typeof property === "symbol")
                return property in target;
            return statsHasField(property);
        },
        get(target, property, receiver) {
            switch (property) {
                case "prototype":
                    return undefined;
                case "constructor":
                case "toString":
                    return target[property];
                case "hasOwnProperty":
                    return statsHasField;
                case "valueOf":
                    return receiver;
                case "buffer":
                    return buf;
                default: {
                    let val;
                    if (typeof property === "symbol" || (val = (target as any)[property]) !== undefined) {
                        return val;
                    }
                    return statsReadField.call(receiver, property, path);
                }
            }
        },
        set(target, property, value, receiver) {
            return false;
        },
        ownKeys(target) {
            return Array.from(statFields);
        },
        getOwnPropertyDescriptor(target, property) {
            return {
                writable: false,
                configurable: true,
                enumerable: true
            };
        },
    });
}

function statsHasField(name: string): boolean {
    return statFields.has(name);
}

function statsReadField<T>(this: Stats, name: string, path: string): number | UInt64 | Date | undefined {
    let field: StatFieldSpec<T> | undefined = (getStatSpec().fields as any)[name];
    if (field === undefined) {
        if (name === "birthtime") {
            return statsReadField.call(this, "ctime", path);
        }

        const msPos = name.lastIndexOf("Ms");
        if (msPos === name.length - 2) {
            return (statsReadField.call(this, name.substring(0, msPos), path) as Date).getTime();
        }

        return undefined;
    }

    const [offset, type] = field;

    const read: FieldReader<any> = (typeof type === "string") ? primitiveFieldReaders[type] : type;
    const value = read(this.buffer, offset, path);
    if (value instanceof Int64 || value instanceof UInt64)
        return value.valueOf();

    return value;
}

const primitiveFieldReaders = {
    U8: (base: NativePointer, offset: number) => base.readU8(offset),
    U16: (base: NativePointer, offset: number) => base.readU16(offset),
    S32: (base: NativePointer, offset: number) => base.readS32(offset),
    U32: (base: NativePointer, offset: number) => base.readU32(offset),
    S64: (base: NativePointer, offset: number) => base.readS64(offset),
    U64: (base: NativePointer, offset: number) => base.readU64(offset),
    Utf8String: (base: NativePointer, offset: number) => base.readUtf8String(-1, offset),
    Utf16String: (base: NativePointer, offset: number) => base.readUtf16String(-1, offset),
};

function readWindowsFileName(base: NativePointer, offset: number): string {
    return readWindowsString(base, offset);
}

function readWindowsFileAttributes(base: NativePointer, offset: number, path?: string): number {
    const attributes = base.readU32(offset);

    let isLink = false;
    if ((attributes & FILE_ATTRIBUTE_REPARSE_POINT) !== 0) {
        enumerateWindowsDirectoryEntriesMatching(path!, data => {
            const reserved0 = data.readU32(36);
            isLink = (reserved0 === IO_REPARSE_TAG_MOUNT_POINT || reserved0 === IO_REPARSE_TAG_SYMLINK);
        });
    }

    const isDir = (attributes & FILE_ATTRIBUTE_DIRECTORY) !== 0;

    let mode;
    if (isLink)
        mode = S_IFLNK;
    else if (isDir)
        mode = S_IFDIR;
    else
        mode = S_IFREG;

    if (isDir)
        mode |= 0x1ed;
    else
        mode |= 0x1a4;

    return mode;
}

function readWindowsFileTime(base: NativePointer, offset: number): Date {
    const fileTime = BigInt(base.readU64(offset).toString()).valueOf();
    const ticksPerMsec = 10000n;
    const msecToUnixEpoch = 11644473600000n;
    const unixTime = (fileTime / ticksPerMsec) - msecToUnixEpoch;
    return new Date(parseInt(unixTime.toString()));
}

function readWindowsFileSize(base: NativePointer, offset: number): UInt64 {
    const high = base.readU32(offset);
    const low = base.readU32(offset + 4);
    return uint64(high).shl(32).or(low);
}

function readTimespec32(base: NativePointer, offset: number): Date {
    const sec = base.readU32(offset);
    const nsec = base.readU32(offset + 4);
    const msec = nsec / 1000000;
    return new Date((sec * 1000) + msec);
}

function readTimespec64(base: NativePointer, offset: number): Date {
    // FIXME: Improve UInt64 to support division
    const sec = base.readU64(offset).valueOf();
    const nsec = base.readU64(offset + 8).valueOf();
    const msec = nsec / 1000000;
    return new Date((sec * 1000) + msec);
}

function returnZero(): number {
    return 0;
}

function returnOne(): number {
    return 1;
}

function throwWindowsError(lastError: number): never {
    throw makeWindowsError(lastError);
}

function throwPosixError(errno: number): never {
    throw makePosixError(errno);
}

function makeWindowsError(lastError: number): Error {
    const maxLength = 256;

    const FORMAT_MESSAGE_FROM_SYSTEM = 0x00001000;
    const FORMAT_MESSAGE_IGNORE_INSERTS = 0x00000200;

    const buf = Memory.alloc(maxLength * 2);
    getWindowsApi().FormatMessage(FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS,
        NULL, lastError, 0, buf, maxLength, NULL);

    return new Error(readWindowsString(buf));
}

function windowsStreamFlags(): number {
    return usesAnsiWindowsApi() ? 0 : FILE_FLAG_OVERLAPPED;
}

function _usesAnsiWindowsApi(): boolean {
    if (!isWindows)
        return false;
    const getVersion = new NativeFunction(kernel32Module().getExportByName("GetVersion"), "uint", [], nativeOpts);
    return (getVersion() & 0x80000000) !== 0;
}

function allocWindowsString(str: string): NativePointer {
    return usesAnsiWindowsApi() ? Memory.allocAnsiString(str) : Memory.allocUtf16String(str);
}

function readWindowsString(address: NativePointer, offset: number = 0): string {
    return (usesAnsiWindowsApi() ? address.readAnsiString(-1, offset) : address.readUtf16String(-1, offset))!;
}

function makePosixError(errno: number): Error {
    const message = getPosixApi().strerror(errno).readUtf8String()!;
    return new Error(message);
}

type AsyncCallback<T> = (error: Error | null, result?: T) => void;

function callbackify<
    F extends (...args: any[]) => any,
    P extends Parameters<F>,
    R extends ReturnType<F>
>(original: F): (...args: [...P, AsyncCallback<R>]) => void {
    return function (...args: [...P, AsyncCallback<R>]): void {
        const numArgsMinusOne = args.length - 1;

        const implArgs = args.slice(0, numArgsMinusOne);
        const callback = args[numArgsMinusOne];

        process.nextTick(function () {
            try {
                const result = original(...implArgs);
                callback(null, result);
            } catch (e) {
                callback(e as Error);
            }
        });
    };
}

const ssizeType = (pointerSize === 8) ? "int64" : "int32";
const sizeType = "u" + ssizeType;
const offsetType = (platform === "darwin" || pointerSize === 8) ? "int64" : "int32";

interface WindowsApi {
    CreateFile(fileName: NativePointerValue, desiredAccess: number, shareMode: number, securityAttributes: NativePointerValue,
        creationDisposition: number, flagsAndAttributes: number, templateFile: NativePointerValue)
        : WindowsSystemFunctionResult<NativePointer>;
    DeleteFile(fileName: NativePointerValue): WindowsSystemFunctionResult<number>;
    GetFileSizeEx(file: NativePointerValue, fileSize: NativePointerValue): WindowsSystemFunctionResult<number>;
    ReadFile(file: NativePointerValue, buffer: NativePointerValue, numberOfBytesToRead: number, numberOfBytesRead: NativePointerValue,
        overlapped: NativePointerValue): WindowsSystemFunctionResult<number>;
    RemoveDirectory(pathName: NativePointerValue): WindowsSystemFunctionResult<number>;
    CloseHandle(object: NativePointerValue): number;
    FindFirstFile(fileName: NativePointerValue, findFileData: NativePointerValue): WindowsSystemFunctionResult<NativePointer>;
    FindNextFile(findFile: NativePointerValue, findFileData: NativePointerValue): number;
    FindClose(findFile: NativePointerValue): number;
    GetFileAttributesEx(fileName: NativePointerValue, infoLevelId: number, fileInformation: NativePointerValue)
        : WindowsSystemFunctionResult<number>;
    GetFinalPathNameByHandle(file: NativePointerValue, filePathBuf: NativePointerValue, filePathLen: number, flags: number)
        : WindowsSystemFunctionResult<number>;
    FormatMessage(flags: number, source: NativePointerValue, messageId: number, languageId: number, buffer: NativePointerValue,
        size: number, args: NativePointerValue): number;
    CreateDirectory(pathName: NativePointerValue, securityAttributes: NativePointerValue): WindowsSystemFunctionResult<number>;
    MoveFile(existingFileName: NativePointerValue, newFileName: NativePointerValue): WindowsSystemFunctionResult<number>;
    MoveFileEx(existingFileName: NativePointerValue, newFileName: NativePointerValue, flags: number): WindowsSystemFunctionResult<number>;
    GetFileAttributes(fileName: NativePointerValue): WindowsSystemFunctionResult<number>;
    SetFileAttributes(fileName: NativePointerValue, fileAttributes: number): WindowsSystemFunctionResult<number>;
    SetFileTime(file: NativePointerValue, creationTime: NativePointerValue, lastAccessTime: NativePointerValue,
        lastWriteTime: NativePointerValue): WindowsSystemFunctionResult<number>;
    GetFullPathName(fileName: NativePointerValue, bufferLength: number, buffer: NativePointerValue, filePart: NativePointerValue)
        : WindowsSystemFunctionResult<number>;
    CreateSymbolicLink(symlinkFileName: NativePointerValue, targetFileName: NativePointerValue, flags: number)
        : WindowsSystemFunctionResult<number>;
    SetFilePointer(file: NativePointerValue, distanceToMove: number, distanceToMoveHigh: NativePointerValue, moveMethod: number)
        : WindowsSystemFunctionResult<number>;
    SetEndOfFile(file: NativePointerValue): WindowsSystemFunctionResult<number>;
    CopyFile(existingFileName: NativePointerValue, newFileName: NativePointerValue, failIfExists: number)
        : WindowsSystemFunctionResult<number>;
}

function _getWindowsApi(): WindowsApi {
    const SF = SystemFunction;
    const NF = NativeFunction;
    const charset = usesAnsiWindowsApi() ? "A" : "W";

    return makeApi<WindowsApi>([
        ["CreateFile", SF, "pointer", ["pointer", "uint", "uint", "pointer", "uint", "uint", "pointer"], undefined, "CreateFile" + charset],
        ["DeleteFile", SF, "uint", ["pointer"], undefined, "DeleteFile" + charset],
        ["GetFileSizeEx", SF, "uint", ["pointer", "pointer"]],
        ["ReadFile", SF, "uint", ["pointer", "pointer", "uint", "pointer", "pointer"]],
        ["RemoveDirectory", SF, "uint", ["pointer"], undefined, "RemoveDirectory" + charset],
        ["CloseHandle", NF, "uint", ["pointer"]],
        ["FindFirstFile", SF, "pointer", ["pointer", "pointer"], undefined, "FindFirstFile" + charset],
        ["FindNextFile", NF, "uint", ["pointer", "pointer"], undefined, "FindNextFile" + charset],
        ["FindClose", NF, "uint", ["pointer"]],
        ["GetFileAttributesEx", SF, "uint", ["pointer", "uint", "pointer"], undefined, "GetFileAttributesEx" + charset],
        ["GetFinalPathNameByHandle", SF, "uint", ["pointer", "pointer", "uint", "uint"], undefined, "GetFinalPathNameByHandle" + charset],
        ["FormatMessage", NF, "uint", ["uint", "pointer", "uint", "uint", "pointer", "uint", "pointer"], undefined, "FormatMessage" + charset],
        ["CreateDirectory", SF, "uint", ["pointer", "pointer"], undefined, "CreateDirectory" + charset],
        ["MoveFile", SF, "uint", ["pointer", "pointer"], undefined, "MoveFile" + charset],
        ["MoveFileEx", SF, "uint", ["pointer", "pointer", "uint"], undefined, "MoveFileEx" + charset],
        ["GetFileAttributes", SF, "uint", ["pointer"], undefined, "GetFileAttributes" + charset],
        ["SetFileAttributes", SF, "uint", ["pointer", "uint"], undefined, "SetFileAttributes" + charset],
        ["SetFileTime", SF, "uint", ["pointer", "pointer", "pointer", "pointer"]],
        ["GetFullPathName", SF, "uint", ["pointer", "uint", "pointer", "pointer"], undefined, "GetFullPathName" + charset],
        ["CreateSymbolicLink", SF, "uint", ["pointer", "pointer", "uint"], undefined, "CreateSymbolicLink" + charset],
        ["SetFilePointer", SF, "uint", ["pointer", "int", "pointer", "uint"]],
        ["SetEndOfFile", SF, "uint", ["pointer"]],
        ["CopyFile", SF, "uint", ["pointer", "pointer", "uint"], undefined, "CopyFile" + charset],
    ]);
}

interface PosixApi {
    open(path: NativePointerValue, oflag: number, mode: number): UnixSystemFunctionResult<number>;
    close(fd: number): number;
    lseek(fd: number, offset: number | Int64, whence: number): UnixSystemFunctionResult<number | Int64>;
    read(fd: number, buf: NativePointerValue, count: number | UInt64): UnixSystemFunctionResult<number | Int64>;
    opendir(name: NativePointerValue): UnixSystemFunctionResult<NativePointer>;
    opendir$INODE64(name: NativePointerValue): UnixSystemFunctionResult<NativePointer>;
    closedir(dir: NativePointerValue): number;
    readdir(dir: NativePointerValue): NativePointer;
    readdir$INODE64(dir: NativePointerValue): NativePointer;
    readlink(path: NativePointerValue, buf: NativePointerValue, size: number | UInt64): UnixSystemFunctionResult<number | Int64>;
    rmdir(path: NativePointerValue): UnixSystemFunctionResult<number>;
    unlink(path: NativePointerValue): UnixSystemFunctionResult<number>;
    stat(path: NativePointerValue, buf: NativePointerValue): UnixSystemFunctionResult<number>;
    stat64(path: NativePointerValue, buf: NativePointerValue): UnixSystemFunctionResult<number>;
    __xstat64(version: number, path: NativePointerValue, buf: NativePointerValue): UnixSystemFunctionResult<number>;
    lstat(path: NativePointerValue, buf: NativePointerValue): UnixSystemFunctionResult<number>;
    lstat64(path: NativePointerValue, buf: NativePointerValue): UnixSystemFunctionResult<number>;
    __lxstat64(version: number, path: NativePointerValue, buf: NativePointerValue): UnixSystemFunctionResult<number>;
    strerror(errnum: number): NativePointer;
    mkdir(path: NativePointerValue, mode: number): UnixSystemFunctionResult<number>;
    rename(oldPath: NativePointerValue, newPath: NativePointerValue): UnixSystemFunctionResult<number>;
    chmod(path: NativePointerValue, mode: number): UnixSystemFunctionResult<number>;
    chown(path: NativePointerValue, owner: number, group: number): UnixSystemFunctionResult<number>;
    utimes(path: NativePointerValue, times: NativePointerValue): UnixSystemFunctionResult<number>;
    realpath(path: NativePointerValue, resolvedPath: NativePointerValue): UnixSystemFunctionResult<NativePointer>;
    free(ptr: NativePointerValue): void;
    symlink(target: NativePointerValue, linkPath: NativePointerValue): UnixSystemFunctionResult<number>;
    truncate(path: NativePointerValue, length: number | Int64): UnixSystemFunctionResult<number>;
    access(path: NativePointerValue, mode: number): UnixSystemFunctionResult<number>;
}

function _getPosixApi(): PosixApi {
    const SF = SystemFunction;
    const NF = NativeFunction;

    return makeApi<PosixApi>([
        ["open", SF, "int", ["pointer", "int", "...", "int"]],
        ["close", NF, "int", ["int"]],
        ["lseek", SF, offsetType, ["int", offsetType, "int"]],
        ["read", SF, ssizeType, ["int", "pointer", sizeType as NativeFunctionArgumentType]],
        ["opendir", SF, "pointer", ["pointer"]],
        ["opendir$INODE64", SF, "pointer", ["pointer"]],
        ["closedir", NF, "int", ["pointer"]],
        ["readdir", NF, "pointer", ["pointer"]],
        ["readdir$INODE64", NF, "pointer", ["pointer"]],
        ["readlink", SF, ssizeType, ["pointer", "pointer", sizeType as NativeFunctionArgumentType]],
        ["rmdir", SF, "int", ["pointer"]],
        ["unlink", SF, "int", ["pointer"]],
        ["stat", SF, "int", ["pointer", "pointer"]],
        ["stat64", SF, "int", ["pointer", "pointer"]],
        ["__xstat64", SF, "int", ["int", "pointer", "pointer"], invokeXstat],
        ["lstat", SF, "int", ["pointer", "pointer"]],
        ["lstat64", SF, "int", ["pointer", "pointer"]],
        ["__lxstat64", SF, "int", ["int", "pointer", "pointer"], invokeXstat],
        ["strerror", NF, "pointer", ["int"]],
        ["mkdir", SF, "int", ["pointer", "uint"]],
        ["rename", SF, "int", ["pointer", "pointer"]],
        ["chmod", SF, "int", ["pointer", "uint"]],
        ["chown", SF, "int", ["pointer", "uint", "uint"]],
        ["utimes", SF, "int", ["pointer", "pointer"]],
        ["realpath", SF, "pointer", ["pointer", "pointer"]],
        ["free", NF, "void", ["pointer"]],
        ["symlink", SF, "int", ["pointer", "pointer"]],
        ["truncate", SF, "int", ["pointer", offsetType]],
        ["access", SF, "int", ["pointer", "int"]],
    ]);
}

function invokeXstat(impl: any, path: string, buf: NativePointerValue): number {
    return impl(STAT_VER_LINUX, path, buf);
}

type ApiSpec = ApiSpecEntry[];
type ApiSpecEntry = DirectApiSpecEntry | WrappedApiSpecEntry;
type DirectApiSpecEntry = [
    name: string,
    ctor: SystemFunctionConstructor | NativeFunctionConstructor,
    retType: NativeFunctionReturnType,
    argTypes: NativeFunctionArgumentType[]
];
type WrappedApiSpecEntry = [
    name: string,
    ctor: SystemFunctionConstructor | NativeFunctionConstructor,
    retType: NativeFunctionReturnType,
    argTypes: NativeFunctionArgumentType[],
    wrapper: ((...args: any[]) => any) | undefined,
    exportName?: string,
];

function makeApi<T>(spec: ApiSpec): T {
    return spec.reduce((api, entry) => {
        addApiPlaceholder(api, entry);
        return api;
    }, {} as T);
}

let kernel32: Module | null = null;

function kernel32Module(): Module {
    if (kernel32 === null)
        kernel32 = Process.getModuleByName("kernel32.dll");
    return kernel32;
}

const nativeOpts: NativeFunctionOptions = (isWindows && pointerSize === 4) ? { abi: "stdcall" } : {};

function addApiPlaceholder<T>(api: T, entry: ApiSpecEntry): void {
    const [name] = entry;
    Object.defineProperty(api, name, {
        configurable: true,
        get() {
            const [, Ctor, retType, argTypes, wrapper, exportName = name] = entry as WrappedApiSpecEntry;

            let impl = null;
            const address = isWindows
                ? kernel32Module().findExportByName(exportName)
                : Module.findGlobalExportByName(exportName);
            if (address !== null)
                impl = new Ctor(address, retType, argTypes, nativeOpts);

            if (wrapper !== undefined && impl !== null)
                impl = wrapper.bind(null, impl);

            Object.defineProperty(api, name, { value: impl });

            return impl;
        }
    });
}

export function createReadStream(path: string, options?: ReadStreamOptions): ReadStream {
    return new ReadStream(path, options);
}

export function createWriteStream(path: string): WriteStream {
    return new WriteStream(path);
}

export const readdir = callbackify(readdirSync);
export const readFile = callbackify(readFileSync);
export const writeFile = callbackify(writeFileSync);
export const appendFile = callbackify(appendFileSync);
export const readlink = callbackify(readlinkSync);
export const rmdir = callbackify(rmdirSync);
export const unlink = callbackify(unlinkSync);
export const stat = callbackify(statSync);
export const lstat = callbackify(lstatSync);
export const mkdir = callbackify(mkdirSync);
export const rename = callbackify(renameSync);
export const chmod = callbackify(chmodSync);
export const chown = callbackify(chownSync);
export const utimes = callbackify(utimesSync);
export const realpath = callbackify(realpathSync);
export const symlink = callbackify(symlinkSync);
export const truncate = callbackify(truncateSync);
export const copyFile = callbackify(copyFileSync);
export const access = callbackify(accessSync);

function memoize<T>(compute: Compute<T>): Compute<T> {
    let value: T;
    let computed = false;

    return function (...args) {
        if (!computed) {
            value = compute(...args);
            computed = true;
        }

        return value;
    };
}

type Compute<T> = (...args: any[]) => T;

export {
    constants,
    readdirSync,
    list,
    readFileSync,
    writeFileSync,
    appendFileSync,
    readlinkSync,
    rmdirSync,
    unlinkSync,
    statSync,
    lstatSync,
    mkdirSync,
    renameSync,
    chmodSync,
    chownSync,
    utimesSync,
    realpathSync,
    symlinkSync,
    truncateSync,
    copyFileSync,
    accessSync,
    existsSync,
    Stats,
};

export default {
    constants,
    createReadStream,
    createWriteStream,
    readdir,
    readdirSync,
    list,
    readFile,
    readFileSync,
    writeFile,
    writeFileSync,
    appendFile,
    appendFileSync,
    readlink,
    readlinkSync,
    rmdir,
    rmdirSync,
    unlink,
    unlinkSync,
    stat,
    statSync,
    lstat,
    lstatSync,
    mkdir,
    mkdirSync,
    rename,
    renameSync,
    chmod,
    chmodSync,
    chown,
    chownSync,
    utimes,
    utimesSync,
    realpath,
    realpathSync,
    symlink,
    symlinkSync,
    truncate,
    truncateSync,
    copyFile,
    copyFileSync,
    access,
    accessSync,
    existsSync,
    Stats,
};
