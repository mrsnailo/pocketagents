# UI renovation walkthrough (R9)

This is a review index for the cleanup PR. [Evidence](evidence/R9.md) and the independent [verdict](verification/R9.md) distinguish successful checks from outstanding phase requirements. A screenshot does not prove a runtime-backed feature works.

| Screen | Final emulator capture |
|---|---|
| Agents | [Agents](shots/R9/agents-standard.png) |
| Node | [Node](shots/R9/node-standard.png) |
| Chat | [Empty conversation](shots/R9/chat-empty-standard.png), [keyboard](shots/R9/chat-keyboard-standard.png) |
| Asks | [Empty queue](shots/R9/asks-standard.png) |
| Memory | [Memory](shots/R9/memory-standard.png) |
| Settings | [General](shots/R9/settings-standard.png), [Agents tab](shots/R9/settings-agents-standard.png) |
| Agent settings | [Editor](shots/R9/agent-settings-standard.png) |
| Usage | [Usage](shots/R9/verify-usage.png) |
| Jobs | [Jobs](shots/R9/jobs-standard.png) |
| Tablet width | [Actual tablet-width layout](shots/R9/tablet-standard.png) |

[Settings at narrow width and 200% text](shots/R9/settings-narrow-font2.png) demonstrates scrolling tabs/navigation. Labels and controls retain their semantics. Other normal/narrow captures are beside it.

The live emulator uses its existing starter profiles and stored data. No messages or approvals were fabricated for these screenshots. Roborazzi's populated, loading, error, armed/destructive, unsaved, Markdown, tool and table scenes use isolated test fixtures in `android/app/src/test/screenshots/r9/`. They cover light/dark, spruce/ocean/rose and the existing spruce fallback for an unknown accent, plus 100%/200% text and nine 800 dp tablet scenes.

The Skills/MCP tabs still contain inherited sample entries, the agent skill-link action is disabled, and several specified pages do not exist. They are recorded as blockers, not presented as working features. Dynamic wallpaper colors and audible TalkBack announcements are not certified. See the verification report for draft-restore and performance findings.
