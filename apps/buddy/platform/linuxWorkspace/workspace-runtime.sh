#!/bin/sh
set -eu
action=$1
inherited_umask=$(umask)
inherited_path=${PATH-}
inherited_lc_all=${LC_ALL-}
inherited_lc_all_set=${LC_ALL+x}
umask 077
export PATH=/usr/bin:/bin LC_ALL=C

fail() {
  case "$action:$1" in
    terminal:WORKSPACE_HOME_INVALID) set -- WSL_WORKSPACE_USER_CHANGED ;;
    terminal:WORKSPACE_VERSION_INVALID|terminal:WORKSPACE_DIGEST_INVALID) set -- WSL_RUNTIME_DAMAGED ;;
    terminal:WORKSPACE_TARGET_UNSUPPORTED) set -- WSL_TERMINAL_UNAVAILABLE ;;
  esac
  echo "$1" >&2
  exit 1
}
storage_failed() { echo WORKSPACE_STORAGE_UNWRITABLE; exit 5; }

program_failed() {
  case "$1" in
    5) storage_failed ;;
    126) echo WORKSPACE_RUNTIME_NOT_EXECUTABLE; exit 6 ;;
    *) echo WORKSPACE_RUNTIME_DAMAGED; exit 4 ;;
  esac
}

[ "$(uname -s)" = Linux ] || fail WORKSPACE_TARGET_UNSUPPORTED
case "$(uname -m)" in
  x86_64) target=linux-x64 ;;
  aarch64) target=linux-arm64 ;;
  *) fail WORKSPACE_TARGET_UNSUPPORTED ;;
esac
case "${HOME-}" in /*) ;; *) fail WORKSPACE_HOME_INVALID ;; esac
base="$HOME/.local/share/lexora/workspace-runtime"
if [ "$action" = terminal ]; then
  [ "$#" = 7 ] || fail WSL_TERMINAL_UNAVAILABLE
fi
uid=$(id -u)
if [ "$action" = identity ]; then
  printf '%s %s\n' "$target" "$uid"
  exit 0
fi

if [ "$action" = inventory ] || [ "$action" = available ]; then
  [ "$uid" = "$2" ] || { printf 'WORKSPACE_USER_CHANGED'; exit 7; }
  if [ "$action" = inventory ]; then
    [ "$(id -un)" = "$3" ] && [ "$HOME" = "$4" ] || { printf 'WORKSPACE_USER_CHANGED'; exit 7; }
  fi
  printf '%s\n' "$target"
  for entry in "$base"/versions/*; do
    candidate=${entry##*/}
    case "$candidate" in *[!0-9a-f]*) continue ;; esac
    [ "${#candidate}" = 64 ] && [ -d "$entry" ] && [ ! -L "$entry" ] || continue
    [ -f "$entry/target" ] && [ ! -L "$entry/target" ] && [ -f "$entry/version" ] && [ ! -L "$entry/version" ] || continue
    [ "$(head -c 16 "$entry/target")" = "$target" ] || continue
    installed=$(head -c 34 "$entry/version") || continue
    case "$installed" in ''|*[!0-9A-Za-z.-]*) continue ;; esac
    printf '%s %s\n' "$installed" "$candidate"
  done
  exit 0
fi

if [ "$action" = browse ] || [ "$action" = directory ]; then
  [ "$uid" = "$2" ] || { printf 'WORKSPACE_USER_CHANGED'; exit 7; }
  requested=$3
  case "$requested" in '') requested=$HOME ;; '~') requested=$HOME ;; '~/'*) requested="$HOME/${requested#??}" ;; /*) ;; *) fail WORKSPACE_PATH_INVALID ;; esac
  cd -P -- "$requested" 2>/dev/null || { printf 'WORKSPACE_DIRECTORY_UNAVAILABLE'; exit 8; }
  printf '%s\0' "$(id -un)" "$HOME" "$PWD"
  if [ "$action" = browse ]; then
    [ -r . ] && [ -x . ] || { printf 'WORKSPACE_DIRECTORY_UNAVAILABLE'; exit 8; }
    index=0
    for entry in ./*; do
      [ -d "$entry" ] && [ ! -L "$entry" ] || continue
      index=$((index + 1))
      [ "$index" -gt "$4" ] || continue
      printf '%s\0' "${entry#./}"
      [ "$index" -lt "$(($4 + 101))" ] || break
    done
  fi
  exit 0
fi

missing_path() (
  parent=$1
  while [ ! -e "$parent" ]; do
    [ ! -L "$parent" ] && [ "$parent" != / ] || exit 1
    case "$parent" in /*) parent=${parent%/*}; parent=${parent:-/} ;; *) exit 1 ;; esac
  done
  [ -d "$parent" ] && [ -x "$parent" ] && [ "$(readlink -f -- "$parent")" = "$parent" ]
)

if [ "$action" = resource-metadata ]; then
  [ "$uid" = "$2" ] && [ "$(id -un)" = "$3" ] && [ "$HOME" = "$4" ] || { printf WORKSPACE_USER_CHANGED; exit 7; }
  cd -P -- "$5" && [ "$PWD" = "$5" ] || exit 8
  shift 5
  for path do
    case "/$path/" in *//*|*/../*|*/./*) exit 8 ;; esac
    if [ ! -e "$path" ] && missing_path "${PWD%/}/$path"; then
      printf 'missing\n'
    elif [ -f "$path" ] && [ -r "$path" ] && [ "$(readlink -f -- "$path" && printf .)" = "${PWD%/}/$path$(printf '\n.')" ]; then
      stat -c '%s %d:%i:%s:%y:%z' -- "$path" || exit 8
    else
      printf 'unreadable\n'
    fi
  done
  exit 0
fi

if [ "$action" = metadata ]; then
  [ "$uid" = "$2" ] || { printf 'WORKSPACE_USER_CHANGED'; exit 7; }
  if [ ! -e "$3" ]; then
    if missing_path "$3"; then printf WORKSPACE_PATH_NOT_FOUND; fi
    exit 8
  fi
  actual=$(readlink -f -- "$3" && printf .)
  [ "$actual" = "$3$(printf '\n.')" ] || exit 8
  if [ -d "$3" ]; then kind=directory; elif [ -f "$3" ]; then kind=file; else exit 8; fi
  printf '%s ' "$kind"
  stat -c '%s %d:%i:%s:%y:%z' -- "$3"
  exit 0
fi

version=$2
digest=$3
case "$version" in ''|*[!0-9A-Za-z.-]*) fail WORKSPACE_VERSION_INVALID ;; esac
case "$digest" in *[!0-9a-f]*) fail WORKSPACE_DIGEST_INVALID ;; esac
[ "${#digest}" = 64 ] || fail WORKSPACE_DIGEST_INVALID
release="$base/versions/$digest"
if [ "$uid" != "$4" ]; then
  case "$action" in shell|terminal) fail WSL_WORKSPACE_USER_CHANGED ;; esac
  printf 'WORKSPACE_USER_CHANGED'
  exit 7
fi

verify_release() (
  cd -P -- "$1" && [ "$PWD" = "$1" ] || exit 1
  [ -f target ] && [ ! -L target ] && [ "$(head -c 16 target)" = "$target" ] || exit 1
  [ -f version ] && [ ! -L version ] && [ "$(head -c 34 version)" = "$version" ] || exit 1
  [ ! -L search-tools ] || exit 1
  set -- lexora-buddy-file-reader lexora-buddy-process-control lexora-buddy-terminal search-tools/rg search-tools/fd
  for file do
    [ -f "$file" ] && [ ! -L "$file" ] && [ -x "$file" ] || exit 1
  done
  modes=$(stat -c '%u:%a' "$base" "$base/versions" . search-tools "$@") || exit 1
  for mode in $modes; do
    case "$mode" in "$uid":[0-7][0145][0145]) ;; *) exit 1 ;; esac
  done
)

verify_owner() {
  case "$1" in ''|*[!0-9a-f-]*) fail WORKSPACE_OWNER_INVALID ;; esac
  [ "${#1}" = 36 ] || fail WORKSPACE_OWNER_INVALID
}

probe_release() {
  "$1/lexora-buddy-process-control" --process-recovery-checkpoint </dev/null >/dev/null || program_failed "$?"
  "$1/search-tools/rg" --version >/dev/null || program_failed "$?"
  "$1/search-tools/fd" --version >/dev/null || program_failed "$?"
  "$1/lexora-buddy-file-reader" --serve "$2/probe" >"$2/reply" <<'PROBE' || program_failed "$?"
{"id":1,"command":{"type":"shutdown"}}
PROBE
  printf '%s %s\n' "$target" "$uid"
  cat "$2/reply"
  printf '\000'
}

case "$action" in
  check)
    [ -d "$release" ] || { echo WORKSPACE_RUNTIME_MISSING; exit 3; }
    verify_release "$release" || { echo WORKSPACE_RUNTIME_DAMAGED; exit 4; }
    mkdir -p "$base/state" || storage_failed
    probe=$(mktemp -d "$base/state/.probe-XXXXXXXX") || storage_failed
    trap 'rm -rf -- "$probe"' EXIT
    trap 'exit 1' HUP INT TERM
    probe_release "$release" "$probe"
    ;;
  install)
    mkdir -p "$base/versions" && [ "$(readlink -f "$base/versions")" = "$base/versions" ] || storage_failed
    stage=$(mktemp -d "$base/versions/.install-XXXXXXXX") || storage_failed
    trap 'rm -rf -- "$stage"' EXIT
    trap 'exit 1' HUP INT TERM
    size=$5
    case "$size" in ''|*[!0-9]*) fail WORKSPACE_ARCHIVE_INVALID ;; esac
    dd bs=65536 iflag=fullblock,count_bytes count="$size" of="$stage/archive" status=none || storage_failed
    (cd "$stage" && printf '%s  archive\n' "$digest" | sha256sum -c - >/dev/null) || fail WORKSPACE_ARCHIVE_INVALID
    mkdir "$stage/runtime" || storage_failed
    if ! detail=$(tar --no-same-permissions -xozf "$stage/archive" -C "$stage/runtime" 2>&1); then
      case "$detail" in
        *'No space left on device'*|*'Disk quota exceeded'*|*'Read-only file system'*|*': Wrote only '*) storage_failed ;;
        *) fail "$detail" ;;
      esac
    fi
    verify_release "$stage/runtime" || fail WORKSPACE_INSTALL_INVALID
    (cd "$stage/runtime" && [ -f files.sha256 ] && [ ! -L files.sha256 ] && sha256sum -c files.sha256 >/dev/null) || fail WORKSPACE_INSTALL_INVALID
    probe_release "$stage/runtime" "$stage"
    IFS= read -r decision && [ "$decision" = activate ] || fail WORKSPACE_PROTOCOL_INVALID
    (
      attempts=0
      until flock -xn 9; do
        [ "$attempts" -lt 30 ] || fail WORKSPACE_INSTALL_BUSY
        attempts=$((attempts + 1))
        sleep 1
      done
      if [ -e "$release" ] || [ -L "$release" ]; then
        if verify_release "$release" && (cd -P -- "$release" && sha256sum -c "$stage/runtime/files.sha256" >/dev/null 2>&1); then
          exit 0
        fi
        mv -T -- "$release" "$stage/damaged"
      fi
      mv -T -- "$stage/runtime" "$release" || {
        if [ -d "$stage/damaged" ]; then mv -T -- "$stage/damaged" "$release"; fi
        storage_failed
      }
    ) 9>"$base/versions/.install.lock"
    ;;
  shell|terminal)
    [ "$HOME" = "$5" ] && user=$(id -un 2>/dev/null) && [ "$user" = "$6" ] || fail WSL_WORKSPACE_USER_CHANGED
    cd -P -- "$7" >/dev/null 2>&1 && [ "$PWD" = "$7" ] || fail WSL_WORKSPACE_DIRECTORY_UNAVAILABLE
    [ "$action" = terminal ] || [ -x /bin/bash ] || fail WSL_BASH_UNAVAILABLE
    verify_release "$release" 2>/dev/null || fail WSL_RUNTIME_DAMAGED
    umask "$inherited_umask"
    if [ "$action" = terminal ]; then
      [ -x "$release/lexora-buddy-terminal" ] || fail WSL_TERMINAL_UNAVAILABLE
      case "${SHELL-}" in
        '') ;;
        /*) [ -f "$SHELL" ] && [ -x "$SHELL" ] || fail WSL_TERMINAL_UNAVAILABLE ;;
        *) fail WSL_TERMINAL_UNAVAILABLE ;;
      esac
      PATH=$inherited_path
      if [ "$inherited_lc_all_set" ]; then LC_ALL=$inherited_lc_all; else unset LC_ALL; fi
      exec "$release/lexora-buddy-terminal"
    fi
    bypass=${no_proxy:-${NO_PROXY:-}}
    bypass="${bypass:+$bypass,}localhost,127.0.0.1,::1"
    export NO_PROXY="$bypass" no_proxy="$bypass"
    exec "$release/lexora-buddy-process-control" --supervise-shell "$8"
    ;;
  search|find|grep|resource-index)
    verify_release "$release" || fail WORKSPACE_INSTALL_INVALID
    root=$5
    start=$6
    cd -P -- "$root" && [ "$PWD" = "$root" ] || exit 8
    case "$start/" in "$root/"*) ;; *) [ "$root" = / ] || exit 8 ;; esac
    if [ "$action" = grep ] && [ -f "$start" ]; then
      [ ! -L "$start" ] || exit 8
      source_name=./${start##*/}
      start=${start%/*}
      start=${start:-/}
    else
      source_name=.
    fi
    if [ "$action" = resource-index ] && [ ! -e "$start" ]; then
      missing_path "$start" || exit 8
      exit 0
    fi
    cd -P -- "$start" && [ "$PWD" = "$start" ] || exit 8
    if [ "$action" = resource-index ]; then
      exec "$release/search-tools/fd" --color=never --print0 --exclude node_modules --glob --exclude .git --type f --max-depth 17 --max-results 5001 -- '*.md' .
    fi
    if [ "$action" = grep ]; then
      pattern=$7
      glob=$8
      literal=$9
      insensitive=${10}
      context=${11}
      set -- --no-config --no-heading --color=never --line-number --with-filename --max-columns=500 --max-columns-preview --no-follow --context "$context"
      if [ "$literal" = 1 ]; then set -- "$@" --fixed-strings; fi
      if [ "$insensitive" = 1 ]; then set -- "$@" --ignore-case; fi
      if [ -n "$glob" ]; then set -- "$@" --glob "$glob"; fi
      case "$start" in
        /) set -- "$@" --glob '!/{proc,sys,dev}/**' --glob '!/etc/{shadow,gshadow}' ;;
        /etc) set -- "$@" --glob '!/{shadow,gshadow}' ;;
      esac
      case "$start" in
        "$HOME/.pi"|"$HOME/.pi/agent"|"$HOME/.codex") set -- "$@" --glob '!**/auth.json' ;;
        "$HOME/.claude") set -- "$@" --glob '!.credentials.json' ;;
        "$HOME/.docker") set -- "$@" --glob '!config.json' ;;
        "$HOME/.local"|"$HOME/.local/share"|"$HOME/.local/share/lexora") set -- "$@" --glob '!**/workspace-runtime/**' ;;
      esac
      exec "$release/search-tools/rg" "$@" --glob '!**/{.git,.ssh,.gnupg,.aws,.kube,.mozilla,.pi,.codex,.claude,.docker,.local,node_modules}/**' --glob '!**/{.netrc,.npmrc,.pgpass}' -- "$pattern" "$source_name"
    fi
    kind=all
    if [ "$action" = find ]; then
      pattern=$7
      set -- --glob --exclude .git
      case "$pattern" in */*) set -- "$@" --full-path; pattern="**/${pattern#./}" ;; esac
    else
      kind=$8
      pattern=${9-}
      set -- --max-depth "$7" --max-results 100 --exclude dist --exclude target --exclude out --fixed-strings --ignore-case
    fi
    case "$start" in
      /) set -- "$@" --exclude /proc --exclude /sys --exclude /dev --exclude /etc/shadow --exclude /etc/gshadow ;;
      /etc) set -- "$@" --exclude /shadow --exclude /gshadow ;;
    esac
    case "$kind" in
      file) set -- "$@" --type f ;;
      directory) set -- "$@" --type d ;;
      all) set -- "$@" --type f --type d ;;
      *) exit 8 ;;
    esac
    exec "$release/search-tools/fd" --color=never --print0 --exclude node_modules "$@" -- "$pattern" .
    ;;
  stream)
    verify_release "$release" || fail WORKSPACE_INSTALL_INVALID
    exec "$release/lexora-buddy-file-reader" --stream
    ;;
  read)
    verify_release "$release" || fail WORKSPACE_INSTALL_INVALID
    exec "$release/lexora-buddy-file-reader"
    ;;
  file-owner)
    profile=$5
    owner=$6
    verify_owner "$profile"
    verify_owner "$owner"
    legacy="$base/state/$profile"
    if [ -f "$legacy/files/operations.sqlite" ] && [ ! -d "$base/state/$owner/files" ]; then
      cd -P -- "$legacy" && [ "$PWD" = "$legacy" ] || storage_failed
      if [ ! -e ssh-owner ]; then
        candidate=$(mktemp .owner-XXXXXXXX) || storage_failed
        trap 'rm -f -- "$candidate"' EXIT
        printf %s "$owner" > "$candidate" || storage_failed
        ln -T -- "$candidate" ssh-owner 2>/dev/null || [ -f ssh-owner ] || storage_failed
      fi
      [ -f ssh-owner ] && [ ! -L ssh-owner ] || storage_failed
      claimed=$(head -c 37 ssh-owner) || storage_failed
      verify_owner "$claimed"
      if [ "$claimed" = "$owner" ]; then owner=$profile; fi
    fi
    printf %s "$owner"
    ;;
  files|stage)
    owner=$5
    verify_owner "$owner"
    verify_release "$release" || fail WORKSPACE_INSTALL_INVALID
    journal="$base/state/$owner/files"
    if [ "$action" = files ]; then
      if [ "$#" != 5 ]; then
        [ "$#" = 7 ] && [ "$HOME" = "$6" ] && [ "$(id -un)" = "$7" ] || fail WORKSPACE_USER_CHANGED
      fi
      export LEXORA_WORKSPACE_PROGRAM_PATH=/usr/local/bin:/usr/bin:/bin
      exec "$release/lexora-buddy-file-reader" --serve "$journal"
    fi
    [ "$#" = 9 ] && [ "$HOME" = "$6" ] && [ "$(id -un)" = "$7" ] || fail WORKSPACE_USER_CHANGED
    upload=$8
    size=$9
    case "$upload" in ''|*[!0-9a-f-]*) fail WORKSPACE_REQUEST_INVALID ;; esac
    case "$size" in ''|*[!0-9]*) fail WORKSPACE_REQUEST_INVALID ;; esac
    [ "${#upload}" = 36 ] && [ "${#size}" -le 16 ] && [ "$size" -le 9007199254740991 ] || fail WORKSPACE_REQUEST_INVALID
    cd -P -- "$journal" && [ "$PWD" = "$journal" ] || storage_failed
    mkdir -p -- publication || storage_failed
    cd -P -- publication && [ "$PWD" = "$journal/publication" ] && [ "$(stat -c '%u:%a' .)" = "$uid:700" ] || storage_failed
    stage="upload-$upload"
    mkdir -- "$stage" || storage_failed
    trap 'rm -rf -- "$stage" || exit 5' EXIT
    trap 'exit 1' HUP INT TERM PIPE
    (
      cd -P -- "$stage" && [ "$PWD" = "$journal/publication/$stage" ] || exit 5
      printf '\001'
      dd bs=65536 iflag=fullblock,count_bytes count="$size" conv=excl oflag=nofollow of=bytes status=none
      [ "$(stat -c %s bytes)" = "$size" ] || exit 5
    )
    printf '\002'
    head -c 1 >/dev/null
    exit 0
    ;;
  *) fail WORKSPACE_REQUEST_INVALID ;;
esac
