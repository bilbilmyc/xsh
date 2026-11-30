# Invoked on the remote host through sh -c. The three arguments are data.
name=$1
directory=$2
startup=$3

ordinary_shell() {
    printf '%s\n' "$1" >&2
    exec "${SHELL:-/bin/sh}" -l
}

command -v tmux >/dev/null 2>&1 || ordinary_shell 'XSH：远端未安装 tmux，已进入普通 Shell。'

if ! tmux has-session -t "=$name" 2>/dev/null; then
    set -- new-session -d -P -F '#{pane_id}' -s "$name"
    if [ -n "$directory" ]; then set -- "$@" -c "$directory"; fi
    # Only the client that successfully creates the session initializes it.
    # Address the returned pane ID even if another client changes windows.
    if pane=$(tmux "$@"); then
        if [ -n "$startup" ]; then
            tmux send-keys -t "$pane" -l -- "$startup" || printf '%s\n' 'XSH：发送 tmux 启动命令失败。' >&2
        fi
    elif ! tmux has-session -t "=$name" 2>/dev/null; then
        ordinary_shell 'XSH：无法创建 tmux 会话，已进入普通 Shell。'
    fi
fi
tmux attach-session -t "=$name" || ordinary_shell 'XSH：无法附着到 tmux 会话，已进入普通 Shell。'
