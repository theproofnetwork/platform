#!/usr/bin/perl
# In a sandbox without network: the tree digest of a bundle's commit
# (verifiers/lean/scripts/tree-digest.sh is the reference) into /out/digest, and the file to
# keep into /out/kept. Exits 12 for submodules, 13 for a tree over the limits.
use strict;
use warnings;
use Digest::SHA;
use IPC::Open2;

my (undef, $commit, $keep) = @ARGV;
my $MAX_FILES = 100_000;
my $MAX_BYTES = 2 * 1024**3;
my $MAX_KEPT  = 512 * 1024;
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
        exit 12 if $type ne 'blob';
        push @entries, [$mode, $oid, $path];
        exit 13 if @entries > $MAX_FILES;
    }
}
close($ls) or die "ls-tree failed\n";

my $pid = open2(my $from, my $to, 'git', '-C', $repo, 'cat-file', '--batch');
binmode $from;
my $digest = Digest::SHA->new(256);
my $total = 0;
for my $entry (@entries) {
    my ($mode, $oid, $path) = @$entry;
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
    while ($left > 0) {
        my $n = read($from, my $chunk, $left < 65536 ? $left : 65536) // die "read\n";
        die "cut off\n" if $n == 0;
        $left -= $n;
        $blob->add($chunk);
        $kept .= $chunk if $wanted && length($kept) < $MAX_KEPT;
    }
    read($from, my $newline, 1) == 1 or die "cut off\n";
    $digest->add("$mode ", $blob->hexdigest, " $path\0");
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
