#!/usr/bin/perl
# In a sandbox without network: the tree digest of a bundle's commit
# (verifiers/lean/scripts/tree-digest.sh is the reference) into /out/digest, and the file to
# keep into /out/kept, and how many lines the tree's text files have into /out/lines (every regular file of at most
# 1 MiB without a NUL in its first 8000 bytes, as git tells text; a line is ended by "\n" or by the end of a file).
# And the browsable copy into /out/sources (#148): a tar of those text files while they fit in 20 MB, its first
# member an index of every file, byte for byte as `platform/src/server/snapshots/source-archive.ts` makes it.
# A submodule (a gitlink, #176) has no content here: its record in the digest is "160000 <commit id> <path>\0", it
# counts no lines and isn't in the browsable copy, and the first one's path (cut to 1024 bytes) goes to /out/submodule,
# as challenges and submissions refuse them. Exits 13 for a tree over the limits.
use strict;
use warnings;
use Digest::SHA;
use IPC::Open2;

my (undef, $commit, $keep) = @ARGV;
my $MAX_FILES = 100_000;
my $MAX_BYTES = 2 * 1024**3;
my $MAX_KEPT  = 512 * 1024;
# Larger files are data, not source: their lines aren't counted, and they aren't in the browsable copy.
my $MAX_COUNTED = 1024 * 1024;
my $MAX_LINES   = 2_147_483_647;
my $lines       = 0;
$ENV{HOME} = '/tmp';
$ENV{GIT_CONFIG_NOSYSTEM} = 1;
$ENV{GIT_CONFIG_GLOBAL} = '/dev/null';
$ENV{GIT_NO_REPLACE_OBJECTS} = 1;
my $repo = '/out/repo';
system('git', 'init', '--bare', '--quiet', $repo) == 0 or die "init\n";
# Its parents aren't in the bundle.
open(my $shallow, '>', "$repo/shallow") or die "shallow\n";
print {$shallow} "$commit\n";
close $shallow;
system('git', '-C', $repo, '-c', 'fetch.fsckObjects=true', 'fetch', '--quiet', '--no-write-fetch-head', '/in/bundle',
    '+refs/heads/snapshot:refs/heads/snapshot') == 0 or die "the bundle can't be read\n";
chomp(my $head = `git -C $repo rev-parse refs/heads/snapshot`);
$head eq $commit or die "another commit\n";

open(my $ls, '-|', 'git', '-C', $repo, 'ls-tree', '-r', '-z', $commit) or die "ls-tree\n";
my @entries;
{
    local $/ = "\0";
    while (my $line = <$ls>) {
        chomp $line;
        my ($mode, $type, $oid, $path) = $line =~ /^([0-7]{6}) (\w+) ([0-9a-f]+)\t(.*)$/s or die "an odd entry\n";
        $type eq 'blob' || ($type eq 'commit' && $mode eq '160000') or die "an entry of type $type\n";
        push @entries, [$mode, $oid, $path];
        exit 13 if @entries > $MAX_FILES;
    }
}
close($ls) or die "ls-tree failed\n";

# -- the browsable copy ------------------------------------------------------------------------------------------
my $MAX_FILES_BYTES = 20_000_000;
my $MAX_INDEX_BYTES = 2_000_000;
my $MAX_PATH_BYTES  = 1024;
my $INDEX_NAME      = 'qedmarket-index.json';
my (@index, $members);
my ($index_bytes, $files_bytes, $unlisted) = (0, 0, 0);
$members = '';

sub padded { my ($n) = @_; return int(($n + 511) / 512) * 512 }
sub pad { my ($d) = @_; return $d . ("\0" x (padded(length $d) - length $d)) }

sub tar_header {
    my ($name, $mode, $size, $type) = @_;
    my $h = pack('a100 a8 a8 a8 a12 a12 a8 a1 a100 a6 a2 a32 a32 a8 a8 a155 a12',
        substr($name, 0, 100), "$mode\0", "0000000\0", "0000000\0", sprintf('%011o', $size) . "\0",
        "00000000000\0", ' ' x 8, $type, '', "ustar\0", '00', '', '', "0000000\0", "0000000\0", '', '');
    substr($h, 148, 8) = sprintf('%06o', unpack('%32C*', $h)) . "\0 ";
    return $h;
}

sub pax_path {
    my ($p) = @_;
    my $base = length($p) + 7;
    my $len = $base + length($base);
    $len = $base + length($len) if length($len) != length($base);
    return "$len path=$p\n";
}

my %ESC = ('"' => '\\"', '\\' => '\\\\', "\b" => '\\b', "\f" => '\\f', "\n" => '\\n', "\r" => '\\r', "\t" => '\\t');
# As JSON.stringify writes a string, in UTF-8 bytes.
sub json_string {
    my ($s) = @_;
    $s =~ s{([\x00-\x1f"\\])}{$ESC{$1} // sprintf('\\u%04x', ord $1)}ge;
    return "\"$s\"";
}

my $UTF8 = qr/\A(?:[\x00-\x7F]|[\xC2-\xDF][\x80-\xBF]|\xE0[\xA0-\xBF][\x80-\xBF]|[\xE1-\xEC\xEE\xEF][\x80-\xBF]{2}
    |\xED[\x80-\x9F][\x80-\xBF]|\xF0[\x90-\xBF][\x80-\xBF]{2}|[\xF1-\xF3][\x80-\xBF]{3}|\xF4[\x80-\x8F][\x80-\xBF]{2})*\z/x;

# One file of the tree, in `ls-tree` order. `$content`: the whole blob of a regular file up to $MAX_COUNTED.
sub archive_file {
    my ($mode, $path, $size, $content) = @_;
    if ($unlisted > 0) {
        $unlisted += 1;
        return;
    }
    my $ok = length($path) <= $MAX_PATH_BYTES && $path =~ $UTF8;
    my $shown = $path;
    if (!$ok) {
        $shown = substr($path, 0, $MAX_PATH_BYTES);
        $shown =~ tr/\x80-\xff/?/;
    }
    my ($why, $member);
    if ($mode eq '120000') { $why = 'link' }
    elsif (!$ok) { $why = 'name' }
    elsif ($size > $MAX_COUNTED || !defined $content) { $why = 'large' }
    elsif (index(substr($content, 0, 8000), "\0") >= 0) { $why = 'binary' }
    else {
        my $pax = pax_path($path);
        $member = tar_header('././@PaxHeader', '0000644', length $pax, 'x') . pad($pax)
            . tar_header($path, $mode eq '100755' ? '0000755' : '0000644', length $content, '0') . pad($content);
        if ($files_bytes + length($member) > $MAX_FILES_BYTES) {
            $why = 'capped';
            undef $member;
        }
    }
    my $entry = '{"path":' . json_string($shown) . ',"mode":"' . $mode . '","bytes":' . $size
        . (defined $why ? ',"why":"' . $why . '"}' : ',"at":' . ($files_bytes + length($member) - padded($size)) . '}');
    if ($index_bytes + length($entry) + 1 > $MAX_INDEX_BYTES) {
        $unlisted = 1;
        return;
    }
    push @index, $entry;
    $index_bytes += length($entry) + 1;
    if (defined $member) {
        $members .= $member;
        $files_bytes += length $member;
    }
}

my $pid = open2(my $from, my $to, 'git', '-C', $repo, 'cat-file', '--batch');
binmode $from;
my $digest = Digest::SHA->new(256);
my $total = 0;
my $submodule;
for my $entry (@entries) {
    my ($mode, $oid, $path) = @$entry;
    if ($mode eq '160000') {
        # Its commit id stands for its content, which isn't in the repository.
        $digest->add("$mode $oid $path\0");
        $submodule //= substr($path, 0, 1024);
        next;
    }
    print {$to} "$oid\n";
    $to->flush();
    my $header = <$from> // die "cat-file ended\n";
    my ($size) = $header =~ /^[0-9a-f]+ blob (\d+)$/ or die "an odd object\n";
    $total += $size;
    exit 13 if $total > $MAX_BYTES;
    my $blob = Digest::SHA->new(256);
    my $wanted = length $keep && $path eq $keep;
    my $kept = '';
    my $left = $size;
    # Lines are counted in regular files up to $MAX_COUNTED bytes that are text: no NUL in their first 8000 bytes.
    my $count = $mode =~ /^100/ && $size > 0 && $size <= $MAX_COUNTED;
    # The same files may be in the browsable copy, the empty ones too.
    my $whole = $mode =~ /^100/ && $size <= $MAX_COUNTED ? '' : undef;
    my ($newlines, $head, $last) = (0, '', '');
    while ($left > 0) {
        my $n = read($from, my $chunk, $left < 65536 ? $left : 65536) // die "read\n";
        die "cut off\n" if $n == 0;
        $left -= $n;
        $blob->add($chunk);
        $kept .= $chunk if $wanted && length($kept) < $MAX_KEPT;
        $whole .= $chunk if defined $whole;
        if ($count) {
            $head .= substr($chunk, 0, 8000 - length $head) if length $head < 8000;
            $newlines += ($chunk =~ tr/\n//);
            $last = substr($chunk, -1);
        }
    }
    read($from, my $newline, 1) == 1 or die "cut off\n";
    $lines += $newlines + ($last eq "\n" ? 0 : 1) if $count && index($head, "\0") < 0;
    $digest->add("$mode ", $blob->hexdigest, " $path\0");
    archive_file($mode, $path, $size, $whole);
    if ($wanted && $mode =~ /^100/) {
        open(my $out, '>', '/out/kept') or die "kept\n";
        print {$out} substr($kept, 0, $MAX_KEPT);
        close $out;
    }
}
close $to;
waitpid $pid, 0;
open(my $out, '>', '/out/digest') or die "digest\n";
print {$out} $digest->hexdigest, "\n";
close $out;
if (defined $submodule) {
    open($out, '>', '/out/submodule') or die "submodule\n";
    print {$out} $submodule or die "submodule\n";
    close $out or die "submodule\n";
}
open($out, '>', '/out/lines') or die "lines\n";
print {$out} ($lines > $MAX_LINES ? $MAX_LINES : $lines), "\n";
close $out;
my $index = '{"version":1,"files":[' . join(',', @index) . '],"unlisted":' . $unlisted . '}';
# Only what pages show: without it the snapshot still counts, and the node reports none.
if (open($out, '>', '/out/sources')) {
    binmode $out;
    my $ok = print {$out} tar_header($INDEX_NAME, '0000644', length $index, '0'), pad($index), $members, "\0" x 1024;
    if (!(close($out) && $ok)) {
        warn "the browsable copy couldn't be written\n";
        unlink '/out/sources';
    }
} else {
    warn "the browsable copy couldn't be written\n";
}
