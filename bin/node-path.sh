# launchd and SSH do not load the interactive shell's mise activation.
aiusage_node_bin="${HOME:-}/.local/share/mise/installs/node/24/bin"
if [[ "$OSTYPE" == darwin* && -n "${HOME:-}" && -f "$aiusage_node_bin/node" &&
      -x "$aiusage_node_bin/node" && "${PATH%%:*}" != "$aiusage_node_bin" ]]; then
    export PATH="$aiusage_node_bin:$PATH"
fi
unset aiusage_node_bin
