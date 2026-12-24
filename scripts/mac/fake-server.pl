#!/usr/bin/perl
use strict;
use warnings;
use IO::Socket::INET;
use JSON::PP qw(encode_json decode_json);

# First stdout line is the port. All later lines are safe to save.
# With a file name as the argument, the request is handed out only once that file is there.
my $gate = shift;
my $listener = IO::Socket::INET->new(LocalAddr => '127.0.0.1', LocalPort => 0,
    Proto => 'tcp', Listen => 8) or die "Cannot listen\n";
$| = 1;
print $listener->sockport, "\n";
my $claim = '{"id":"10000000-0000-4000-8000-000000000001","goal":{"id":"20000000-0000-4000-8000-000000000002","title":"Check"},"machine_name":"Check","model":null,"effort":null,"prompt":"Reply once","signed_request":null,"signed_reply":null,"claude_session_id":null,"check_command":null}';
my $sent = 0;
$SIG{PIPE} = 'IGNORE';

sub respond {
    my ($client) = @_;
    my $first = <$client> // return;
    my ($path) = $first =~ m{^POST (/[^ ?]*) HTTP/};
    my $length = 0;
    while (my $line = <$client>) {
        last if $line =~ /^\r?\n$/;
        $length = $1 if $line =~ /^Content-Length:\s*(\d+)/i;
        print $client "HTTP/1.1 100 Continue\r\n\r\n" if $line =~ /^Expect: 100-continue/i;
    }
    return if $length > 1048576;
    my $body = '';
    return unless read($client, $body, $length) == $length;
    my ($status, $reply, $flag) = ('204 No Content', '', '');
    $path //= '';
    if ($path eq '/api/machine-connect') {
        $status = '201 Created';
        $reply = encode_json({ secret => 'xbm_' . ('B' x 43), ai_key => 'xbk_' . ('C' x 43) });
    } elsif ($path eq '/api/machine/heartbeat') {
        $status = '200 OK';
        $reply = '{"extended":0}';
    } elsif ($path eq '/api/machine/claim') {
        if ((!defined $gate || -e $gate) && !$sent++) {
            $status = '200 OK';
            $reply = $claim;
        }
    } elsif ($path eq '/api/machine/requests/10000000-0000-4000-8000-000000000001/finish') {
        my $v = eval { decode_json($body) };
        $flag = ref($v) eq 'HASH' && ($v->{status} // '') eq 'done'
            && ($v->{result} // '') eq 'CLEAN_PC_REPLY' ? ' match' : ' mismatch';
    } elsif ($path ne '/api/machine/unregister') {
        $status = '404 Not Found';
        $path = 'unknown';
    }
    print time(), " $path$flag\n";
    print $client "HTTP/1.1 $status\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ",
        length($reply), "\r\n\r\n", $reply;
}

while (my $client = $listener->accept) {
    $client->autoflush(1);
    respond($client);
    close $client;
}
