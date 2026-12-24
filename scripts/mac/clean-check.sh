#!/bin/bash
set -u
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
unset CDPATH PERL5OPT PERL5LIB
export NO_PROXY=127.0.0.1 no_proxy=127.0.0.1
checks=0
failed=
ok() { echo "OK  $1  $2"; checks=$((checks+1)); }
ng() { echo "NG  $1  $2"; failed="$failed${failed:+,}$1"; }
finish() {
    if [ "${cleanup_pending:-no}" = yes ]; then
        trap - EXIT
        cleanup
    fi
    if [ -n "$failed" ]; then echo "RESULT=FAIL failed=$failed"; exit 1; fi
    echo "RESULT=PASS checks=$checks"
    exit 0
}
fail() { ng "$@"; finish; }
[ "$#" -ge 1 ] && [ "$#" -le 2 ] && [ -f "$1" ] || fail input 'expected receiver [receiver.json]'
[ "$(uname)" = Darwin ] || fail platform 'macOS required'
script=$(cd "$(dirname "$0")" && pwd -P) || fail input 'script directory'
tmp=$(mktemp -d /private/tmp/receiver-check.XXXXXXXX) || fail temp mktemp
export HOME="$tmp" TMPDIR="$tmp"
label="com.xandurbolte.receiver.check-${tmp##*.}"
service="gui/$(id -u)/$label"
plist="$HOME/Library/LaunchAgents/$label.plist"
dir="$HOME/config"
exe="$HOME/check"
server=
owned=no
gate="$tmp/gate"
loaded() { launchctl print "$service" >/dev/null 2>&1; }
unload() {
    for ((i=0;i<10;i++)); do
        loaded || return 0
        launchctl bootout "$service" >/dev/null 2>&1
        sleep 0.2
    done
    ! loaded
}
cleanup() {
    if [ "$owned" = yes ]; then
        unload || ng cleanup "could not unload $service"
    fi
    if [ -n "$server" ]; then kill "$server" 2>/dev/null; wait "$server" 2>/dev/null; fi
    rm -rf "$tmp" || ng cleanup 'temporary directory remains'
}
trap cleanup EXIT
cleanup_pending=yes
trap 'exit 1' INT TERM HUP
cp "$1" "$exe" && chmod 700 "$exe" || fail input copy
if [ "$#" = 2 ]; then
    expected=$(/usr/bin/perl -MJSON::PP -0777 -e 'print decode_json(scalar <STDIN>)->{files}{"macos-universal"}{sha256}' < "$2" 2>/dev/null) || fail sha256 manifest
    hash=$(shasum -a 256 "$exe") || fail sha256 shasum
    [ "${hash%% *}" = "$expected" ] || fail sha256 mismatch
    ok sha256 match
else
    echo 'SKIP  sha256  no receiver.json'
fi
# file and lipo may both be missing. Read big-endian fat_arch entries then.
archs=$(file -b "$exe" 2>/dev/null) || archs=
if [[ $archs != *arm64* || $archs != *x86_64* ]]; then
    archs=$(lipo -archs "$exe" 2>/dev/null) || archs=$(/usr/bin/perl -e '
        read(STDIN, my $header, 8) == 8 or exit 1;
        my ($magic, $count) = unpack("NN", $header);
        my $size = $magic == 0xcafebabe ? 20 : $magic == 0xcafebabf ? 32 : 0;
        exit 1 if !$size || $count > 128;
        for (1..$count) {
            read(STDIN, my $entry, $size) == $size or exit 1;
            my $cpu = unpack("N", $entry);
            print "arm64 " if $cpu == 0x0100000c;
            print "x86_64 " if $cpu == 0x01000007;
        }' < "$exe") || fail architectures 'invalid universal file'
fi
[[ $archs = *arm64* && $archs = *x86_64* ]] || fail architectures 'missing CPU'
ok architectures 'arm64 x86_64'

loaded && fail launchd 'label in use'
owned=yes
events="$tmp/events"
/usr/bin/perl "$script/fake-server.pl" "$gate" > "$events" &
server=$!
for ((i=0;i<50;i++)); do [ -s "$events" ] && break; sleep 0.1; done
read -r port < "$events" && [[ $port =~ ^[0-9]+$ ]] || fail server 'no port'
url="http://127.0.0.1:$port"
run() {
    output=$("$exe" --task-name "$label" --config-dir "$dir" "$@" 2>&1)
    rc=$?
    result=$(printf '%s\n' "$output" | tail -1)
    unset output
}
setup() { run --setup --name Check --server "$url" --code "xbc_$(printf '%043d' 0)"; }
reject() {
    setup
    [ "$rc" -ne 0 ] && [ "$result" = "RESULT=NG $2" ] &&
        [ ! -e "$dir" ] && [ ! -e "$plist" ] && ! loaded &&
        [ "$(wc -l < "$events")" -eq 1 ] || fail "$1" "expected $2 and no side effects"
    ok "$1" "$2"
}

# setup.rs also searches both absolute prefixes after PATH.
if [ -f /opt/homebrew/bin/claude ] || [ -f /usr/local/bin/claude ] ||
   [ -f /opt/homebrew/bin/codex ] || [ -f /usr/local/bin/codex ] ||
   command -v claude >/dev/null || command -v codex >/dev/null; then
    echo 'SKIP  receiver-no-ai  system AI found'
else
    reject receiver-no-ai no-claude
fi
mkdir "$tmp/bin" || fail fake mkdir
cat > "$tmp/bin/claude" <<'SH'
#!/bin/sh
case "$1 $2" in
    'auth status') test -f "${0%/*}/logged-in" ;;
    'mcp get') exit 1 ;;
    'mcp add'|'mcp remove') exit 0 ;;
    '-p --output-format')
        [ "$3" = json ] || exit 1
        echo '{"result":"CLEAN_PC_REPLY","is_error":false,"session_id":"30000000-0000-4000-8000-000000000003"}' ;;
    *) exit 1 ;;
esac
SH
chmod 700 "$tmp/bin/claude" || fail fake chmod
export PATH="$tmp/bin:$PATH"
reject receiver-not-logged-in claude-not-logged-in
touch "$tmp/bin/logged-in" || fail fake login
setup
[ "$rc" = 0 ] && [ "$result" = RESULT=OK ] && loaded && [ -f "$plist" ] &&
    [ -s "$dir/key.dpapi" ] && grep -Fq "$url" "$dir/config.json" &&
    grep -q ' /api/machine-connect$' "$events" && grep -q ' /api/machine/heartbeat$' "$events" ||
    fail receiver-setup 'check launchd GUI session and first heartbeat'
ok receiver-setup 'launchd and heartbeat'
# launchd gives the resident the real HOME, not ours. After a request it opens the conversation in the Claude app of
# the person using this Mac (claude://resume), so switch that off before the server hands out the request (the gate).
# Loading the saved plist again is also what happens at the next login.
unload || fail receiver-reload 'could not unload'
/usr/bin/perl -MJSON::PP -0777 -pi -e '
    my $v = decode_json($_); $v->{open_in_desktop} = JSON::PP::false; $_ = encode_json($v)' "$dir/config.json" &&
    grep -q '"open_in_desktop":false' "$dir/config.json" || fail receiver-reload config
touch "$gate" || fail receiver-reload gate
launchctl bootstrap "gui/$(id -u)" "$plist" >/dev/null 2>&1 && loaded || fail receiver-reload 'saved plist does not start'
ok receiver-reload 'starts from the saved plist'
deadline=$((SECONDS+100))
while ! grep -q '/finish match$' "$events" && ((SECONDS < deadline)); do sleep 1; done
if grep -q ' /api/machine/claim$' "$events" && grep -q '/finish match$' "$events"; then
    ok receiver-round-trip 'reply matched'
else
    ng receiver-round-trip 'missing claim or matching finish'
fi
sleep 2 # the app would be opened just after the finish
if grep -qi 'desktop app' "$dir/receiver.log"; then ng receiver-isolated 'touched the Claude app'; fi
run --uninstall --remove-config
[ "$rc" = 0 ] && [ "$result" = RESULT=OK ] && ! loaded &&
    [ ! -e "$plist" ] && [ ! -e "$dir/key.dpapi" ] && [ ! -e "$dir/config.json" ] &&
    [ ! -e "$dir/xandurbolte-receiver" ] && grep -q ' /api/machine/unregister$' "$events" ||
    fail receiver-uninstall 'check unregister and local removal'
ok receiver-uninstall 'unregistered and removed'
finish
