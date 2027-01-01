#!/bin/sh
# Raises the version in package.blood and prints the new one.
# Usage: bump-version.sh major|minor|patch|none [package.blood]
set -eu

part=$1
file=${2:-package.blood}

old=$(sed -n 's/^    version: "\([0-9]*\.[0-9]*\.[0-9]*\)"$/\1/p' "$file")
case $old in
    [0-9]*.[0-9]*.[0-9]*) ;;
    *) echo "no X.Y.Z version in $file" >&2; exit 1 ;;
esac

major=${old%%.*}
patch=${old##*.}
minor=${old#*.}
minor=${minor%.*}

case $part in
    major) new=$((major + 1)).0.0 ;;
    minor) new=$major.$((minor + 1)).0 ;;
    patch) new=$major.$minor.$((patch + 1)) ;;
    none) new=$old ;;
    *) echo "expected major, minor, patch or none, not '$part'" >&2; exit 1 ;;
esac

if [ "$new" != "$old" ]; then
    sed -i "s/^    version: \"$old\"\$/    version: \"$new\"/" "$file"
fi
echo "$new"
