# Third-party notices

Canvoyage is MIT licensed (see LICENSE). It contains code adapted from the
following projects. Files that contain adapted code carry a header naming the
original file.

## Relay (Obsidian plugin) — MIT

Source: https://github.com/No-Instructions/Relay (commit ec02199, 2026-12-16)

Copyright (c) 2024 No Instructions, LLC

Adapted: canvas data model and merge helpers, canvas presence (live cursors,
selection and drag previews, viewport frames), Obsidian canvas typings, the
method-patching helper, and the ideas for binding a live canvas view to a
shared document.

```
MIT License

Copyright (c) 2024 No Instructions, LLC

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Relay's name, logo and hosted services are not used. Canvoyage does not
talk to Relay servers and does not use Relay's proprietary control plane.

## node-diff3 / Project Synchrotron — MIT (via Relay)

Only if `diff3` code is copied from Relay; see the header of the file that uses it.

## Runtime dependencies

yjs, y-protocols, lib0 (MIT, Kevin Jahns), ws (MIT), diff-match-patch (Apache-2.0,
Google), monkey-around (ISC), y-codemirror.next (MIT).
