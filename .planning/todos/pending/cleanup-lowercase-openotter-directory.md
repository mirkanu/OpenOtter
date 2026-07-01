---
title: Clean up lowercase /home/services/openotter directory
date: 2026-07-01
priority: Low
---

**Task:** Remove the leftover `/home/services/openotter` directory (lowercase) created during Hetzner disk migration.

**Why:** This directory is not the actual project — the git repo and running app are in `/home/services/OpenOtter` (uppercase). The lowercase directory was created during migration and is now unused.

**Commands:**
```bash
# Verify nothing important is in lowercase directory
ls -la /home/services/openotter/

# Remove if safe to delete
rm -rf /home/services/openotter/
```

**Blocking:** None — this is cleanup-only, transcription service already fixed.
