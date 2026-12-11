# Legacy World preview recovery fixture

`legacy-world-preview.cyoa-backup.zip` was created through Creator's ordinary verified-backup endpoint on producer commit `5f3c9b7f0e1b3d88fa06791cfaed871507ea60dd`.

The disposable project uses the neutral `initializePreviewOpening` and `previewWorld` helpers. Apply the World while its start location is bound to the original opening. Then add a full-game preface with a choice leading to that opening, set it as the passage structure's start, and approve the updated plan. Accept the original opening and boundary drafts. Review and compile `openingSelection` (original opening to boundary), then create a verified project backup. The producer's preview and restore both accepted these untouched bytes.

The captured World has no introduction field. Its start location's exact passage version is present in the preview's pinned snapshot, but the full-game start in the same snapshot's structure is the preface. The preview starts at the original opening.

SHA-256: `672d2eacde6214ae7c48500caa8726f4a94e3195a47d856f988d1e331a298b12`.
