# Decision records

Why the native app is built the way it is. Each record describes the code on the
day it was written: line numbers, file names and the old GPUI crates have moved
on since. The decision and its reasons are what still counts.

| Record | Question |
|---|---|
| [D-01](D-01-worker-thread-replacement.md) | How work is split across threads, and who owns state in flight |
| [D-02](D-02-render-architecture.md) | How the frame budgets are met, and how presented frames are measured |
| [D-03](D-03-drive-request-count.md) | How Drive sync gets by with as few requests as Electron |
| [D-04](D-04-updater-and-handover.md) | Updates, and moving over from the Electron app |
| [D-05](D-05-release-layout.md) | What a release contains, and how it is built reproducibly |
| [D-06](D-06-accessibility-level.md) | Which accessibility level ships |
| [D-07](D-07-helper-on-audiohostbackend.md) | Whether the audio helper moves onto `AudioHostBackend` |

Labels such as `R-05`, `Q-02` or `C-71`, `COMPLETION_PLAN.md` and the `*_REVIEW.md`
files are work notes that were removed when the port was finished. The last
commit that has them is d36dc99b, on pull request 146.
