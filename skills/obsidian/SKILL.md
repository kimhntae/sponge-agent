---
name: obsidian
description: Search and read notes in your local Obsidian vault. Set OBSIDIAN_VAULT_PATH to your vault directory.
metadata: {"sponge": {"requires": {"bins": ["grep", "find", "cat"], "env": ["OBSIDIAN_VAULT_PATH"]}}}
---

# Obsidian Skill

Searches and reads notes in a local Obsidian vault. `$OBSIDIAN_VAULT_PATH` sets the vault path.

## Check the vault path

```bash
ls "$OBSIDIAN_VAULT_PATH" 2>/dev/null \
  || echo "Warning: OBSIDIAN_VAULT_PATH not found: $OBSIDIAN_VAULT_PATH"
```

## Search notes by title (file name)

```bash
find "$OBSIDIAN_VAULT_PATH" -type f -name "*.md" -iname "*<keyword>*" | head -20
```

## Search notes by content (file list)

```bash
grep -r -l -i "<keyword>" "$OBSIDIAN_VAULT_PATH" --include="*.md" | head -20
```

## Search notes by content (with context)

```bash
grep -r -n -i "<keyword>" "$OBSIDIAN_VAULT_PATH" --include="*.md" -A 2 -B 1 | head -60
```

## Read a specific note

```bash
cat "<absolute path taken from the search results>"
```

## Tips

- Pass a path from the search results to `cat` as is to see the whole note.
- The `-i` flag makes the search case-insensitive.
- Set the vault path: `export OBSIDIAN_VAULT_PATH="/path/to/your/vault"`
