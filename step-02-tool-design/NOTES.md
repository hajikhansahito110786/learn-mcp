Live /mcp URL: https://learn-mcp-step-02.bootcamp-mcp-pk.workers.dev/mcp

## Claude test, 1 Dec 2026 (video: step-02-claude-test.mp4)

result after connecting step02 related connector    step-02-claude-test.mp4 recording and included in repo of this repo  text extracted here pasted as What notes do I have?

You don't have any saved notes yet. The notes connector is working, but nothing has been created in it.

I can create one for you, such as a call summary or a follow-up. Just give me a title and the text.

Save a note: called Ali at Karachi Foods, he wants a price list on Friday

Saved. The note is titled "Karachi Foods call" and says you called Ali at Karachi Foods and he wants a price list on Friday.

Show me the Karachi Foods note in full

Karachi Foods call
Created: 2026-12-01 at 14:10 UTC

Called Ali at Karachi Foods. He wants a price list on Friday.

Show me the note with id zzz99999

There's no note with the id "zzz99999". The only note saved right now is "Karachi Foods call" (id ac808d55). Want me to open it again, or did you mean a different note?

Delete the Karachi Foods note

I deleted the "Karachi Foods call" note. You have no saved notes now.

## ChatGPT test, 2 Dec 2026

All five prompts worked against the Step 02 server: list_notes, create_note,
get_note, an unknown id (our "No note with id" error came back) and delete_note.
ChatGPT first searched its own Library for prompt 1, so I named the server URL
in my prompts after that. Claude picked the connector without being told.
There is no update tool yet.

## What I would do differently next time

Paste the Cloudflare token as its own single step, not inside a block of commands, because the hidden prompt takes the next pasted line instead. Keep long jobs under nohup, because my terminal connection dropped once.
