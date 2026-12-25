/*
 * Pocket Desktop bridge native launcher (Windows PE).
 * Electron spawn() requires a native executable when shell is false; .cmd / .js are not executable images.
 * Verbatim argv forwarding (preserves JSON quotes in --startup-client-info) via GetCommandLineW().
 * Fallback: if node or the bridge script is missing, launch POCKET_BRIDGE_REAL_CLI directly so Desktop always starts.
 */
#define _CRT_SECURE_NO_WARNINGS
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>

#define PB_MAX_PATH 4096

static int read_env(const wchar_t *name, wchar_t *buffer, DWORD capacity) {
    DWORD length = GetEnvironmentVariableW(name, buffer, capacity);
    if (length == 0 || length >= capacity) { buffer[0] = L'\0'; return 0; }
    return 1;
}

static int file_exists(const wchar_t *path) {
    DWORD attributes = GetFileAttributesW(path);
    return attributes != INVALID_FILE_ATTRIBUTES && (attributes & FILE_ATTRIBUTE_DIRECTORY) == 0;
}

static const wchar_t *skip_program_name(const wchar_t *line) {
    const wchar_t *cursor = line;
    if (*cursor == L'"') {
        cursor++;
        while (*cursor != L'\0' && *cursor != L'"') cursor++;
        if (*cursor == L'"') cursor++;
    } else {
        while (*cursor != L'\0' && *cursor != L' ' && *cursor != L'\t') cursor++;
    }
    while (*cursor == L' ' || *cursor == L'\t') cursor++;
    return cursor;
}

static int run_verbatim(const wchar_t *program, const wchar_t *prefix_arg, const wchar_t *tail, int hide_window) {
    size_t capacity = wcslen(program) + wcslen(tail) + 64;
    if (prefix_arg != NULL) capacity += wcslen(prefix_arg);
    wchar_t *line = (wchar_t *)calloc(capacity, sizeof(wchar_t));
    if (line == NULL) return 127;
    int written = prefix_arg == NULL
        ? _snwprintf(line, capacity, L"\"%ls\" %ls", program, tail)
        : _snwprintf(line, capacity, L"\"%ls\" \"%ls\" %ls", program, prefix_arg, tail);
    if (written <= 0 || (size_t)written >= capacity) { free(line); return 127; }

    STARTUPINFOW startup;
    PROCESS_INFORMATION process;
    ZeroMemory(&startup, sizeof(startup));
    ZeroMemory(&process, sizeof(process));
    startup.cb = sizeof(startup);
    startup.dwFlags = STARTF_USESTDHANDLES;
    startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);

    DWORD flags = CREATE_UNICODE_ENVIRONMENT | (hide_window ? CREATE_NO_WINDOW : 0);
    int status = 127;
    if (CreateProcessW(program, line, NULL, NULL, TRUE, flags, NULL, NULL, &startup, &process)) {
        WaitForSingleObject(process.hProcess, INFINITE);
        DWORD exit_code = 1;
        GetExitCodeProcess(process.hProcess, &exit_code);
        CloseHandle(process.hThread);
        CloseHandle(process.hProcess);
        status = (int)exit_code;
    }
    free(line);
    return status;
}

int wmain(int argc, wchar_t **argv) {
    (void)argc; (void)argv;
    wchar_t self[PB_MAX_PATH];
    wchar_t dir[PB_MAX_PATH];
    wchar_t node[PB_MAX_PATH];
    wchar_t script[PB_MAX_PATH];
    wchar_t real[PB_MAX_PATH];

    if (GetModuleFileNameW(NULL, self, PB_MAX_PATH) == 0) return 127;
    wcsncpy(dir, self, PB_MAX_PATH - 1);
    dir[PB_MAX_PATH - 1] = L'\0';
    wchar_t *slash = wcsrchr(dir, L'\\');
    if (slash != NULL) *slash = L'\0';

    if (!read_env(L"POCKET_BRIDGE_NODE", node, PB_MAX_PATH)) {
        wcsncpy(node, L"D:\\Program Files\\nodejs\\node.exe", PB_MAX_PATH - 1);
    }
    if (!read_env(L"POCKET_BRIDGE_SCRIPT", script, PB_MAX_PATH)) {
        _snwprintf(script, PB_MAX_PATH, L"%ls\\..\\desktop-bridge.mjs", dir);
    }

    const wchar_t *tail = skip_program_name(GetCommandLineW());

    if (file_exists(node) && file_exists(script)) {
        return run_verbatim(node, script, tail, 1);
    }

    if (read_env(L"POCKET_BRIDGE_REAL_CLI", real, PB_MAX_PATH) && file_exists(real)) {
        return run_verbatim(real, NULL, tail, 0);
    }

    fwprintf(stderr, L"[pocket-bridge] launcher missing node/script; cannot start CLI\n");
    return 127;
}
