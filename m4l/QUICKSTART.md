# Strudel4Live · v0.2.0-alpha.1 for macOS

Use a disposable 4/4 Set in Live 12 Suite or Standard with Max for Live. This preview is still being tested in Live.

1. Extract the ZIP. Keep the entire **Strudel4Live** folder together, including the scripts and node_modules. You can keep this preview separate from an older installation.
2. Drag **Strudel4Live.amxd** from the extracted folder onto a MIDI track before an instrument. Match the ID in **Setup** to **BUILD.txt** beside the device. Press Play in Live to hear the starter pattern.
3. Open **Edit code**. Change a note and press Shift+Enter to apply it. The pattern changes at the next bar. Use **Complete** for suggestions and **History** to load earlier code as a draft.
4. Click **Render…** and choose **Session**, **Arrangement**, or **Both**. **Cancel** leaves the Set untouched. Check the grid, then press **Append** once. Session scenes appear at the bottom. The Arrangement take starts at the first full bar after the last clip on any destination track. Check the completion message for its position.
5. Choose **Play clips** to silence generated MIDI. Launch a scene or play the reported bars in Live. Use Live’s Back to Arrangement button if a Session clip is still overriding a track. If a silent track is flagged **Armed** in Parts, try disarming it manually when safe. **Play code** resumes generation. Stop any clips on the device track to avoid doubling.

For a full song, choose **Edit code → Load example → Apply** to play [Afterimage](../examples/afterimage.strudel). At 108 BPM, use a Drum Rack on the device track and assign bass and keys to two separate MIDI tracks in **Parts**. Add a bass sound and an electric piano. The **Both** preview should show two scenes, six loops and nine Arrangement clips over 16 bars. Rendering twice should give you two independent takes.

Use Cmd+C and Cmd+V in the code area. If Live intercepts the keys, try Ctrl+C and Ctrl+V, the editor’s **Copy** and **Paste** buttons or the context menu. **Open file…** loads a local program as a draft. You can recover unsent edits with **Restore draft** before pressing **Apply**.

## Try the native controls

In Afterimage, **S1** sets bass velocity and **S2** sets keys velocity. Look below the code for the names and current values. In Live, try drawing automation for **Slider 1**. The device maps up to eight `slider()` calls in source order. Keep those calls in top-level constants in the same order to preserve your mappings.

Preview holds the MIDI captured when you opened it. Moving a dial changes live playback. Click **Refresh** to include the new value in a take. Render does not read ahead through automation lanes.

A step at a bar line may miss the first note. Max keeps the velocity of notes already in the roughly 200 ms scheduling queue. Try moving the automation earlier and check a MIDI recording.

## Regression pass in a disposable Set

Record the build ID, Live and Max versions, macOS version and MIDI port names. Use a fresh Set or a copy. Leave your original Set closed.

1. Load Drift after the device. Create a uniquely named Wavetable track. Open the **chords** picker once and check that Wavetable appears. Assign it and verify the port in **Setup**, channel 2, Monitor In and activity on both tracks.
2. Move S1 and apply a two-part pattern with **bass** first and **keys** second. Assign keys to Wavetable. In **Play code**, verify both meters and audio. Save a copy and reopen it without quitting Live. Allow about three seconds after the port opens. **Waiting** may appear while Live refreshes its inputs. Before selecting anything, check the new port in Setup and Wavetable’s **MIDI From**, Ch. 2, Monitor In, both meters and audio. Check code, S1, History and Remote off.
3. If **Reconnect** persists, record the old and new ports, actual input, channel, monitor and any `[strudel] reconnect` lines in the Max Console before reselecting Wavetable. In a separate pass, deliberately change the input, channel or monitor. Switch playback modes, save and reopen. Verify the manual choice survives. Choose **Reconnect** in Parts only when you want the device to take over again.
4. Append clips, arm Wavetable with recording stopped and switch to **Play clips**. Check the Armed flag, Auto monitoring and unchanged arm switch. Launch the clip. Compare metering before and after manually disarming. Reopen Parts to refresh the flag.
5. In a draft, copy and paste the following block with the line break after the last line. Try the keyboard, toolbar and context menu separately. Check the adjacent comments, blank line, single insertion and Undo. Playback should stay unchanged until Apply.

```js
// first line
// second line

bass: note("d2*4")
```

6. Loop four bars, then stop. For a timing check, inspect recorded note starts and ends around the wrap. Meter activity alone cannot confirm note-off timing.

### Why the reopen check matters

On build `867c1256` in Live 12.4.16, the saved track and device state agreed on port 19590, Ch. 2 and Monitor In. Live still listed 19590 during the Set exchange. Node opened 19784 about 1.27 seconds before Live logged the new MIDI list. In a replay with the old input still listed, the earlier engine immediately required **Reconnect** and never retried. The logs did not capture the exact input returned to Max. The new engine reports its routing snapshots in the Max Console. Automatic recovery still needs confirmation on real instruments.

## What to check

- Try a typo and check the line marker. Browse **History** and choose **Restore draft**. Playback should keep going until you apply working code.
- Move a dial, preview, change the dial again and append. Compare the clip with a refreshed take. Check that the dial changes do not create history entries.
- Add your own clip named "Verse 1" on a destination track and a scene named "bars 1-8". Render twice, editing a note in the first take between renders. Check that all three edits survive.
- If Live refuses a write, any new clips already added remain. Check the set before retrying.

Only run trusted code and open trusted Sets. The device evaluates JavaScript. No separate Node installation, AI assistant or Remote access is needed. The included [source](../README.md) builds with Node 20 or newer. Licensed under [AGPL-3.0-or-later](../LICENSE).
