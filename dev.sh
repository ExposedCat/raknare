#!/bin/bash

DEBUG=${DEBUG:-"app:*"} deno run --watch --env-file=.env -INERS --allow-ffi src/app.ts