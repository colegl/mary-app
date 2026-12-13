# Medication loop dry run

Run this before Mary relies on the reminders. It takes about an hour spread over two days, and nothing in it is shown to Mary as anything but a labelled test. Do it with the Chromebook where it will live, on the home Wi-Fi.

Write down the result of each step. If any step fails, stop and fix it before going further.

## Day 1: the loop on short timings (about 30 minutes)

Use the **Dry run** section of the admin page. A test dose says "Time for your test pills · This is a test" on the kiosk, and every alert it raises starts with `[TEST]`. Since 2026-12-13 the kiosk has no confirm button: Mary confirms by replying OK to the text.

| # | Do | Expect |
|---|---|---|
| 1 | Admin → **Send a test alert to my phone** | Within seconds, a notification on the Pixel; **Recent alerts** shows "delivered: yes". |
| 2 | Start a test dose: starts in 1, remind again 2, alert 4. Watch the kiosk. | Within about a minute the kiosk shows "Time for your test pills · This is a test", silently and with no buttons, then goes back to the pictures after a minute (or at once if tapped). It comes up once more at 2 minutes. At about 4–5 minutes, a `[TEST]` not-confirmed push. Confirming is by text (see T3–T4). |
| 7 | **Gary override.** Start a test dose; when it shows, click **Mark done** in the admin page. | The kiosk leaves the reminder within about a minute, and no alert is sent. Repeat with **Skip**. |
| 8 | **Kiosk offline.** Close the kiosk app (or turn Wi-Fi off) for 20 minutes. | "Mary's kiosk is offline" push at about 15–16 minutes; "back" push within 5 minutes of reopening. |
| 9 | **Reboot.** Restart the Chromebook and sign in. | The app reopens on its own (from Startup) and Status shows a fresh check-in. Note whether you had to make it full screen by hand. |
| 10 | **Sync failure** (optional). In Google Calendar settings, click **Reset** next to the secret address. Wait 30 minutes, then paste the new address in the admin page's Calendar box. | A "calendar sync failing" push after the second failed sync, and "recovered" after reconnecting. The kiosk kept showing the events it had. |

## Text reminders (about 15 minutes, before Mary gets any texts)

Do this once the texting phone is connected (admin → Text reminders → Connect phone). Put your own phone in **Test number** in the admin page's **Text reminders** section, and leave **Text Mary her reminders** ticked: test doses text the test number, never Mary.

| # | Do | Expect |
|---|---|---|
| T1 | Click **Send a test text to the test number**. | The text arrives on your phone within seconds, and **Recent texts** shows it as "sent". If it says "not sent", the reason is under it. |
| T2 | Reply **OK** to it. | Recent texts shows your reply as "no dose due; sent to you", and a "texted the reminder number" push arrives. That proves replies come back. |
| T3 | Start a test dose: starts in 0, remind again 2, alert 4. Don't reply. | A "test pills" text at once, the "just checking" text at 2 minutes, and the `[TEST]` not-confirmed push at about 4–5 minutes. |
| T4 | Now reply **OK**. | "Thank you, Mary! Love, Gary" comes back, Doses shows "Mary texted OK", and a `[TEST] …texted back OK` follow-up push arrives. |
| T5 | Start another test dose (starts in 0). Reply **which pills?** | Nothing is counted; the question arrives as a push. Then reply **done**: counted, thank-you text. |
| T6 | Start one more, and click **Mark done** in the admin page before 2 minutes. | No "just checking" text at 2 minutes. |
| T7 | Click **Send a test text to Mary** with Mary nearby. | It arrives on her phone, from the number you saved in her contacts. |

## Day 2: a real dose, with you there (about 20 minutes)

Set the real dose times, upload the pillbox compartment photos, and turn the doses **On**. Then pick the next dose and be in the room.

| # | Do | Expect |
|---|---|---|
| 11 | Before the dose: open **Today** on the kiosk. | The dose shows with its time ("12 noon"); the frame strip shows the previous dose as done if it was confirmed. |
| 12 | At the dose time, watch Mary (or play Mary). | The text arrives on her phone, and the kiosk shows the reminder silently for a minute, with the right compartment photo, then goes back to the pictures. |
| 13 | She replies **OK** to the text. | "Thank you, Mary! Love, Gary" comes back, and the frame strip shows "Noon pills done". |
| 14 | Check the pillbox. | The compartment on screen matches the one she emptied. |
| 15 | Next dose: let it go 60 minutes without a reply while you're nearby. | The "just checking" text and a second brief kiosk reminder at 30 minutes, the real (non-test) alert at 60. Mark it done or skipped from the admin page after checking. |

## After the dry run

- Leave the timings at 30 / 60 to start. Adjust **Remind again**, **Alert me after** and **Reminder stays up** per dose once you've seen a week of real use.
- Watch the **Doses** table for the first week: late replies, misses, or a pattern of replies right at the end of the window are all worth a look.
- Repeat steps 1, 2–4 and 8 after any code change to the medication loop, and once a month as a check that alerts still reach the phone.
