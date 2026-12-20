#!/bin/sh
# Edit assets/src/main.js and assets/src/style.css, then run this to make the
# minified files the site loads (assets/main.js, assets/style.css).
# Afterwards bump ?v= on every page. Do NOT upload assets/src/ to the server.
set -e
cd "$(dirname "$0")"
B='/*! (c) KSF Food Industries, ksffood.com. All rights reserved. Unauthorised copying prohibited. */'
npx -y esbuild@0.24.0 main.js --minify --target=es2017 --legal-comments=none "--banner:js=$B" --outfile=../main.js
npx -y esbuild@0.24.0 style.css --minify --legal-comments=none "--banner:css=$B" --outfile=../style.css
