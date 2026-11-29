# What a snapshot's content hash is, written down a second time for the tests. Sourced by snapshots.test.ts.
tree_digest() {
    local dir="$1" commit="$2" entry meta path mode oid tab
    tab="$(printf '\t')"
    git -C "$dir" ls-tree -r -z "$commit" | while IFS= read -r -d "" entry; do
        meta="${entry%%"$tab"*}"
        path="${entry#*"$tab"}"
        read -r mode _ oid <<<"$meta"
        # A submodule's content isn't in the repository: its commit id stands for it.
        if [ "$mode" = 160000 ]; then
            printf "%s %s %s\0" "$mode" "$oid" "$path"
        else
            printf "%s %s %s\0" "$mode" "$(git -C "$dir" cat-file blob "$oid" | sha256sum | cut -d" " -f1)" "$path"
        fi
    done | sha256sum | cut -d" " -f1
}
