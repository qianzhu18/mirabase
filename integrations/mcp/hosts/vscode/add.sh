#!/bin/sh
code --add-mcp '{"name":"mirabase","type":"http","url":"https://api.mirabase.io/mcp/lean","headers":{"Authorization":"Bearer ${env:MIRABASE_API_KEY}"}}'
