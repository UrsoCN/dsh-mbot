# Frozen maintenance reader

`027551e.tar.gz` contains the actual tracked core/plugin/package sources at the manifest source commit, exported by `git archive`. It contains no model output, user profile, credential or native data. Tests verify its hash, extract only into `/tmp` and supply the already-installed SDK dependencies through a temporary node_modules link.

The reference is used only to capture fixed native/Git sources, validate a Dreaming proposal and restore its committed checkpoint, or compare historical context/checkpoint/reply and domain compaction proofs against the isolated readers. Tests never activate its Host, create an Agent/Session, grant a data lease or run a model through it. Comparing the old and migrated algorithms on the same real audited data detects byte/provenance drift that a new writer and new reader might otherwise share. Artifacts remain excluded from the npm package.
