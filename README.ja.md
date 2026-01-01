<p align="center"><img src="docs/assets/brand/mirabase-banner-dark.webp" alt="Mirabase" width="600"></p>

<p align="center">
  <a href="https://github.com/mirabase/mirabase/actions/workflows/ci.yml"><img src="https://github.com/mirabase/mirabase/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/mirabase/mirabase/discussions"><img src="https://img.shields.io/github/discussions/mirabase/mirabase" alt="Discussions"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License: Apache-2.0"></a>
  <a href="https://discord.gg/6ABG3vbdn5"><img src="https://img.shields.io/badge/chat-Discord-5865F2.svg" alt="Discord"></a>
</p>

<p align="center"><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.es.md">Español</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a></p>

**Mirabase はオープンソースの Agentic Dropbox です。AI エージェントにファイルシステム、ナレッジベース、長期メモリを提供する、単一のセルフホスト型エンジンです**。メモリサービス、ファイルストレージ、RAG パイプラインをつなぎ合わせる必要はありません。エージェントは REST または MCP 経由でファイルや会話を書き込みます。Mirabase はすべての書き込みをバージョン管理し、検索用にインデックス化して、メモリを抽出します。各メモリは根拠となるファイルバージョンと文を引用し、ファイルが変わると追従して更新されます（[他製品との比較](https://mirabase.io/compare)）。

コンテキストコンパイラを 1 回呼び出すと、タスクに必要な内容がトークン予算内で返されます。LoCoMo のテストでは、会話全体を送る場合と比べて入力トークン数が 82% 少なく、正解率はその 96% でした（[ベンチマーク](#ベンチマーク)）。Mirabase は自分のインフラ上で動き、作業ファイルを保持してセッションをまたいで決定事項を覚えておくエージェントのためのものです。

| やりたいこと | 始める場所 |
| --- | --- |
| Claude Code や Codex にセッションをまたぐメモリを持たせる | [mirabase/skills](https://github.com/mirabase/skills)：Claude Code プラグイン（Codex 向けの `AGENTS.md` セクション付き） |
| API でエージェントを作る | [クイックスタート](#クイックスタート)、次に[コードから使う](#コードから使う) |
| 自分のインフラで動かす | [セルフホスティング](docs/self-hosting.md) |
| Mem0、Zep、Letta から移行する | [@mirabase/migrate](integrations/migrate/)（初期段階。各サービスからエクスポートまたは保存した JSON をインポート） |

> [!NOTE]
> プレリリース版: 0.11.0 はまだ公開されていないため、クイックスタートではこのチェックアウトからエンジンをビルドします（初回のみ、10〜15 分）。API は今後も変更される可能性があります。詳細は[まだ用意されていないもの](#まだ用意されていないもの)を参照してください。

[クイックスタート](#クイックスタート) · [エージェントを接続する](#エージェントを接続する) · [仕組み](#仕組み) · [ベンチマーク](#ベンチマーク) · [ドキュメント](docs/README.md) · [セルフホスティング](docs/self-hosting.md) · [ロードマップ](ROADMAP.md)

<img alt="ターミナルの録画: デモがファイルの書き込み、If-Match を使った編集、2 つのバージョンの表示、編集後のバージョンから抽出されたメモリの一覧表示、そのバージョンを引用した質問への回答を順に実行する様子。" src="docs/assets/demo.gif" width="820">

<sub>このデモではファイル内の "Friday" を "Monday" に編集しており、抽出されたメモリと回答はすべて編集後のバージョンを引用します。スターターと代替モデル上で <code>docs/assets/record-demo.sh</code> を使って録画し、通常の 2 倍速で再生しています。</sub>

## Mirabase を選ぶ理由

- **メモリ、ファイルシステム、ナレッジベースを 1 つのエンジンで。** エージェントの作業ファイル、検索可能なナレッジ、長期メモリを 1 つのストアに保存し、1 つの API（REST と MCP）で扱えます。メモリサービス、ファイルストレージ、RAG パイプラインをつなぎ合わせる必要はありません。
- **履歴付きファイル。** エージェントはパス指定でファイルを書き込み、変更のたびに一覧表示、差分比較、復元が可能な不変のバージョンが作られます。ブランチ、スナップショット、ゴミ箱にも対応しています。テキスト、Markdown、PDF、Office ドキュメント、Web ページを解析でき、OCR と文字起こしを設定すれば画像や音声も解析します。
- **出典を引用するメモリ。** ファイルや会話から抽出されたメモリは、根拠となるファイルバージョンと文を引用します。メモリを直接書き込むこともできます。抽出と回答にはモデルエンドポイントが必要です（スターターには代替モデルが含まれています）。
- **編集に追従するメモリ。** ファイルを変更すると、変更されていない文に紐づくメモリは即座に新しいバージョンへ移り、編集されたテキストに由来するメモリはバックグラウンドジョブによって置き換わります。事実が変更された場合（「パリに住んでいる」のあとに「ベルリンに引っ越した」となった場合）、古いメモリは `replaced_by` とともに履歴に残り、読み取り時には現在の値が先に返されます。
- **トークンコストを削減するコンテキストコンパイラ。** コンテキストコンパイラ（`POST /v2/retrieval/context`）を 1 回呼び出すだけで、タスクに必要なパッセージ、メモリ、ファイルを指定したトークン予算内に収まるようコンパイルします。LoCoMo のテストでは、会話全体を渡す場合と比べて入力トークン数を 82% 削減しつつ、正解率の 96% を維持しました（[ベンチマーク](#ベンチマーク)）。
- **根拠がなければ控える回答、取り消せる忘却。** `POST /v2/retrieval/answer` はファイルバージョンを引用し、保存データに回答の根拠がない場合は `status: "abstained"` を返します。メモリを忘却すると即座に非表示になり、デフォルトでは 30 日以内であれば復元できます。消去すると元に戻せません。
- **オープンでモジュール式、拡張しやすい。** Apache-2.0。モデル、埋め込み、リランカー、OCR、文字起こしは型付きのポートの背後にあり、OpenAI 互換のエンドポイントや Ollama を使うことも、プラグインを追加することもできます。密ベクトル検索は Qdrant で実行し、小規模なデプロイでは PostgreSQL 内でも実行できます。ファイルは S3 互換ストレージかローカルディスクに保存でき、SDK、CLI、フレームワーク統合もこのリポジトリにあります。[Mirabase の拡張](docs/architecture.md#extending-mirabase)を参照してください。

## クイックスタート

自分で運用したくない場合は、[Mirabase Cloud](https://mirabase.io/?utm_source=github&utm_medium=readme&utm_campaign=oss) が同じエンジンと API をホスト型サービスとして提供します。

前提条件:

- Git
- Docker Engine 20.10 以降と Compose 2.24 以降（macOS は Docker Desktop、OrbStack、Colima。Linux は `docker-ce` と `docker-compose-plugin`）。Docker にメモリ 6 GiB、空きディスク 12 GB
- Bash 互換シェル（Windows では WSL 2 と Docker Desktop の連携を利用。未テスト）
- `curl`。また [docs/mcp.md](docs/mcp.md) のキー発行コマンドには `jq` が必要
- 実行にモデルの API キーやローカルの Node.js 環境は不要です。スターターは Docker 内で動作し、小さなローカル埋め込みモデルと内蔵の代替回答モデルを使います（[コードから使う](#コードから使う)の例には Node.js 24 と pnpm、または Python か Go が必要です）。一覧は[必要なもの](docs/self-hosting.md#what-you-need)にあり、`./scripts/self-host.sh doctor --starter` で確認できます

エンジンのイメージはまだ公開されていないため、初回起動時にはこのチェックアウトから `mirabase-engine:local` をビルドします。これには 10〜15 分かかります（2 回目以降は再利用されます。チェックアウトを更新した後は `--build` を付けて実行してください）。初回起動時には小さな埋め込みモデル（610 MiB）も一度だけダウンロードするので、キーなしで意味による検索ができます。次の 3 つのコマンドでエンジンとデータベースを起動し、API URL とキーをシェルに読み込みます。

```bash
git clone https://github.com/mirabase/mirabase.git && cd mirabase
docker compose -f compose.quickstart.yml up -d --wait
eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)"
```

最初のリリース以降は、[`scripts/install.sh`](scripts/install.sh) を使って、クローンと起動を 1 つのコマンド `curl -fsSL https://raw.githubusercontent.com/mirabase/mirabase/main/scripts/install.sh | sh` で行えます。最新リリースを `./mirabase` にダウンロードし、公開済みのエンジンイメージでスターターを起動して、次に実行する `eval` とデモのコマンドを表示します。必要なのは Docker、`curl`、`tar` だけで、`sudo` は使いません。

デモを実行すると、書き込み、編集、差分、抽出されたメモリ、引用付きの回答までを一通り確認できます。

```bash
docker compose -f compose.quickstart.yml exec engine node dist/starter/main.js demo
```

```text
1. Write /demo/launch.md
   version ver_9b70…
2. Edit "on Friday" to "on Monday" with If-Match: "ver_9b70…"
   version ver_b1d0…
3. History of /demo/launch.md: 2 versions in total, newest first: ver_b1d0…, ver_9b70…
   -We ship the Quokka release on Friday.
   +We ship the Quokka release on Monday.
4. Memories extracted from the file (processing runs in the background)
   "Tina owns the launch checklist."
     from /demo/launch.md @ ver_b1d0… (the edited version)
   "We ship the Quokka release on Monday."
     from /demo/launch.md @ ver_b1d0… (the edited version)
5. Answer: When do we ship the Quokka release?
   We ship the Quokka release on Monday. [c1]
   [c1] /demo/launch.md @ ver_b1d0…
```

手順 4 を見てください。ファイルが編集された後、抽出されたメモリは更新後の文を含み、新しいバージョン（`ver_b1d0…`）を引用しています。手順 5 の回答でも同じバージョンが引用されています。

REST API を直接試すには、ファイルを書き込んで検索します。

```bash
curl -fsS -X PUT "$MIRABASE_API_URL/v2/spaces/default/files?path=/notes/plan.md" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: text/markdown" \
  --data-binary 'We ship on Friday. Tina owns the launch.'

curl -fsS -X POST "$MIRABASE_API_URL/v2/retrieval/search" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: application/json" \
  -d '{"query": "who owns the launch"}'
```

検索レスポンスには、`/notes/plan.md` と書き込み時の `version_id` が返ります。コマンドが失敗した場合は、`docker compose -f compose.quickstart.yml logs engine` で原因を確認できます。`up` が `port is already allocated` で止まった場合は、ポート 4010 を別のプログラムが使っています。`compose.quickstart.yml` と同じ場所の `.env` ファイルに `MIRABASE_PORT=4020` を追加して、もう一度 `up` を実行してください。`MIRABASE_PORT` を変更したら、`eval` の行をもう一度実行してください。新しいポートのアドレスが出力されます。

スターターの代替モデルは、最も一致する文をそのまま引用して回答します。そのためバージョン管理と引用はエンジンによるものですが、言い回しは代替モデルによる簡易的なものです。実際のモデルを接続するには、プロバイダーのキーを 1 つシェルで export するか（`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`GEMINI_API_KEY` など）、Ollama を起動してから `./scripts/setup-models.sh` を実行します。`.env` を書き込み、エンジンを再起動し、各モデルを実際に呼び出して確認します（[設定ガイド](docs/configuration.md#models)）。スターターを停止するには `docker compose -f compose.quickstart.yml down` を実行します（データとキーも削除する場合は `-v` を付けます）。

スターターは Mirabase を試すためのもので、実データ用ではありません。データベースのパスワードは固定で、通信は平文の HTTP です。`127.0.0.1` のままで使い、実データには[1 台構成](docs/self-hosting.md#docker-compose-one-machine)を使ってください。`env` コマンドが出力する `MIRABASE_API_KEY` はルートキーです。そのシェルからコーディングエージェントを起動せず、エージェントごとに専用のキーを発行してください（[docs/mcp.md](docs/mcp.md#give-the-agent-its-own-key)）。

## コードから使う

0.11.0 が公開されるまでは、このチェックアウトから SDK をインストールしてください（[docs/sdks.md](docs/sdks.md)）。クライアントは、上記の `env` コマンドで読み込んだスターターの URL とキーを自動的に読み取ります。

**TypeScript**

```ts
import { Mirabase } from "@mirabase/sdk";

const mb = new Mirabase(); // reads MIRABASE_API_URL and MIRABASE_API_KEY

await mb.files.write(
  "/notes/plan.md",
  "# Plan\n\nWe ship on Friday. Tina owns the launch.\n",
  { waitSeconds: 10 },
);
const pack = await mb.context("when do we ship, and who owns it?", {
  budget_tokens: 2000,
  render: "compact",
});
console.log(pack.rendered?.text); // passages and memories, within 2,000 tokens
```

**Python**

```python
from mirabase import Mirabase

mb = Mirabase()  # reads MIRABASE_API_URL and MIRABASE_API_KEY

mb.files.write(
    "/notes/plan.md",
    "# Plan\n\nWe ship on Friday. Tina owns the launch.\n",
    wait_seconds=10,
)
pack = mb.context(
    "when do we ship, and who owns it?",
    budget_tokens=2000,
    render="compact",
)
print(pack["rendered"]["text"])  # passages and memories, within 2,000 tokens
```

## エージェントを接続する

エンジンは `$MIRABASE_API_URL/mcp` で MCP エンドポイントを提供しています。エージェントごとに、必要な Space とフォルダにスコープを絞った専用のキーを発行してください（[docs/mcp.md](docs/mcp.md#give-the-agent-its-own-key)）。ルートキーにはキー発行を含むテナント全体の権限があるため、常駐クライアントには決して設定しないでください。エージェントのキーを `AGENT_KEY` に設定したうえで、使用するクライアントにサーバーを追加します。

**Claude Code**

```bash
claude mcp add --transport http mirabase "$MIRABASE_API_URL/mcp" \
  --header "Authorization: Bearer $AGENT_KEY"
```

**Codex** はキーそのものではなく環境変数名を保存するため、Codex を起動するシェルで `AGENT_KEY` をエクスポートしてください。

```bash
codex mcp add mirabase --url "$MIRABASE_API_URL/mcp" --bearer-token-env-var AGENT_KEY
```

`/mcp?toolsets=core,memory` を使うと core と memory のツールのみが一覧に含まれ、エージェントが接続ごとに読み込むツール定義を約 40% 削減できます（[ベンチマーク](docs/benchmarks.md#mcp-tool-definition-tokens)）。[docs/mcp.md](docs/mcp.md#connect-a-client) には、Cursor、Claude Desktop などその他のクライアントの接続手順、各クライアントで事前にインストールが必要なもの、会話を保存する Claude Code プラグインについて記載しています（プラグインは上記の `claude mcp add` の行の代わりに使用し、併用はしないでください）。セルフホストのエンジンは API キーのみを受け付けます。OAuth サインインしか提供しないコネクタは接続できません。

<details><summary>Claude Code または Codex にセットアップを任せる</summary>

空のディレクトリで Claude Code または Codex を開き、次のプロンプトを貼り付けてください。

```text
https://github.com/mirabase/mirabase をクローンして新しい mirabase ディレクトリに移動し、
AGENTS.md を読んでください。その中の "If you were asked to set Mirabase up for someone"
セクションの手順に従って、このマシンに Mirabase をセットアップしてください。前提条件を確認し、
Docker Compose でスタータースタックを起動し、API URL とキーを読み込んでデモを実行します。
その後、どの MCP クライアントを使っているかと、エージェントに読み取りのみを許可するか書き込みも
許可するかを尋ねてください。docs/mcp.md に従い、そのアクセス権限を持つ専用 API キーを作成して
クライアントをローカルの MCP サーバーに接続し、クライアントのサーバー一覧に表示されることを確認
してください。ルートキーは決してクライアント設定に含めず、キーの全文は出力しないでください。
各ステップを説明し、コマンドが失敗した場合は停止して理由を説明してください。
```

</details>

## 仕組み

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/layers-dark.svg">
  <img alt="Space の 4 つの層: エージェントがファイルや会話を書き込むと、バージョン管理されたファイルとして保存され、解析・インデックス化されてナレッジとなり、ファイルバージョンと文を引用するメモリへと変換されます。コンテキストコンパイラはこれら 3 つすべてを参照し、タスクごとにトークン予算内で引用付きのコンテキストパックを 1 つ返します。" src="docs/assets/layers-light.svg" width="680">
</picture>

1 つの Space は同じデータの上に 4 つの層を持ち、各層はその前の層の上に構築されます。

1. **バージョン管理されたファイル**: パス、不変のバージョン、ブランチ、ゴミ箱。
2. **抽出されたナレッジ**: 各バージョンを解析・チャンク化し、表を含めて全文検索およびベクトル検索用にインデックス化。
3. **来歴付きメモリ**: ファイルや会話から抽出した事実。それぞれファイルバージョンと文を引用。
4. **コンテキストコンパイラ**: 3 つの層すべてから、タスクごとに引用付きのパックを 1 つ生成。呼び出し元のアクセス権限を再確認し、トークン予算内に収める。

層ごとに 18 秒の動画（英語）が 1 本ずつあり、ファイルを編集したときに何が起きるかを示す動画がもう 1 本あります。

<img alt="動画：3 つのエージェントが 1 つの Space を共有し、それぞれが自分のキーと役割を持ちます。コーディングエージェントはコードを直接書き込み、リサーチエージェントによる計画の編集は承認待ちになり、すべての変更は変更フィードに記録され、ファイルが以前のバージョンに戻されます。" src="docs/assets/films/01-file-system.gif" width="820">

<img alt="動画：オプションのナレッジマップが Space の事実をトピックごとにまとめ、同じ人物や企業に言及するファイルを結び付け、重複ファイル 1 つと、置き換えられた契約書 1 つに印を付け、モデルを使わずに表の列を合計し、launch.md のバージョン 2 を引用する事実を返します。" src="docs/assets/films/02-knowledge-base.gif" width="820">

<img alt="動画：チャットの発言が、出典を引用するメモリになります。ベルリンからリスボンへの引っ越し後、ベルリンのメモリは履歴に残り、読み取り時にはリスボンが返されます。電話番号を忘れるよう頼むと、元に戻せる形で非表示になります。新しいセッションでは保存された好みが使われます。" src="docs/assets/films/03-memory.gif" width="820">

<img alt="動画：タスクのコンテキストが 4,000 トークンの予算を超えており、POST /v2/retrieval/context がその予算内に収まる引用付きコンテキストパックを組み立てます。LoCoMo で Claude Haiku が回答した場合、質問あたりの入力は会話全体の 31,299 トークンに対して 5,510 トークン、正解率は 86.10% に対して 82.92% です。" src="docs/assets/films/04-context-compiler.gif" width="820">

<img alt="動画：launch.md がバージョン 1 として書き込まれ、すぐに検索できるようになります。事実とメモリが抽出され、それぞれがバージョン 1 を引用します。金曜日を月曜日に書き換えると、変わらなかったメモリはバージョン 2 に移り、金曜日のメモリは置き換えられます。そのため、「いつリリースするか」への答えは、launch.md のバージョン 2 を引用した月曜日になります。" src="docs/assets/films/05-files-to-memory.gif" width="820">

内部構造:

- **役割を切り替えられる単一エンジンプロセス。** 1 つの Node.js エンジン（`apps/mirabase-engine`）が `/v2`、`/mcp`、バックグラウンドジョブをすべて処理します。`MIRABASE_ROLE` で `ingest`、`retriever`、`worker` を選択でき、未設定の場合は 3 つすべてを担います。
- **状態管理とジョブは PostgreSQL に集約。** PostgreSQL がファイル、バージョン、チャンク、メモリ、ジョブキューを保持します。テナント間は行レベルセキュリティで分離され、別途メッセージブローカーを用意する必要はありません。
- **原本ファイルとベクトル。** 原本ファイルはオブジェクトストレージまたはローカルディレクトリに保存されます。密ベクトルはベクトルインデックスに保存され、スターター構成では PostgreSQL を使います。
- **モデルは HTTP エンドポイントとして接続。** 埋め込み、リランキング、チャット用のモデルは、いずれも任意の HTTP エンドポイントとして設定できます。
- **返却前に権限と最新性を再確認。** 検索候補は結果を返す前に PostgreSQL と照合され、呼び出し元のアクセス権限と現在のバージョンが再確認されます。

**なぜファイル中心なのか。** Mirabase はソースファイルを信頼できる唯一の情報源として扱い、そこからバージョン、検索用パッセージ、メモリを派生させます。たとえばポリシーファイルを 14 日から 30 日へ編集した場合、引用文が変わっていないメモリは即座に新バージョンへ移ります。変更された箇所に紐づくメモリは再度蒸留され、1 つのトランザクションで置き換えられます（更新が届かない場合は、デフォルトで 6 時間の猶予期間の後に失効します）。ファイルを削除すると紐づくメモリも非表示になり、復元すれば元に戻ります。完全削除を行うと、別のソースで裏付けられていない限りメモリも削除されます。

書き込みから忘却までのメモリのライフサイクル、リクエストの経路、リポジトリ構成、拡張手順については [docs/architecture.md](docs/architecture.md) を参照してください（コーディングエージェント向けには [AGENTS.md](AGENTS.md) があります）。

## ベンチマーク

LoCoMo（1,540 問）：

| システム | 正解率 |
| --- | --- |
| Mirabase（旧 v1 API、独自実行） | 82.21% |
| MemOS | 80.76% |
| Mem0 | 64.20% |

3 つのシステムはすべて、同じ評価フレームワーク（EverOS）上で同じ回答モデル（gpt-4.1-mini）を使用して実行され、gpt-4o-mini によって判定されました（MemOS と Mem0 については、さらに 2 つの判定モデルとの平均）。設定と注意点：[docs/benchmarks.md](docs/benchmarks.md)。

### 入力トークン数

モデルに会話全体を渡す場合と比べて、Mirabase は入力トークン数を 82% 減らし、正解率の 96% を維持します（LoCoMo、Claude Haiku が回答）。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/token-chart-dark.svg">
  <img alt="LoCoMo（Claude Haiku が回答）における質問あたりの入力トークン数の棒グラフ：会話全体をプロンプトに含める場合は 31,299 トークン（正解率 86.10%）、Mirabase コンテキスト（deep ティア、予算 4,000 トークン）は 5,510 トークン（正解率 82.92%）。" src="docs/assets/token-chart-light.svg" width="820">
</picture>

| 構成（LoCoMo、Claude Haiku が回答） | 正解率 | 質問あたりの入力トークン数 |
| --- | --- | --- |
| 会話全体をプロンプトに含める | 86.10% | 31,299 |
| Mirabase コンテキスト（deep ティア、予算 4,000 トークン） | 82.92% | 5,510 |

入力トークン数には、指示、質問、コンテキストを含む回答用プロンプト全体が計上されます。トークン数の比較はこのリポジトリの `/v2` API で実行したものです（2026-12-02）。最初の表（1,540 問）は以前の v1 API で実行したものです。LoCoMo にはホールドアウト分割がなく、ハーネスと各問の出力もまだこのリポジトリに含まれていません（[設定と注意点](docs/benchmarks.md)）。

## デプロイ

4 つの構成はいずれも同じイメージと同じマイグレーションを使用し、違いはドライバとレプリカ数だけです。単一マシンでは、`./scripts/self-host.sh up` の 1 コマンドで完全な Docker Compose スタックをセットアップして起動できます。0.11.0 がリリースされるまでは公開イメージがないため、Kubernetes と AWS では[このチェックアウトからイメージをビルド](docs/self-hosting.md#build-the-image)し、アクセス可能なレジストリへプッシュする必要があります。

| | スターター | 単一マシン | Kubernetes | AWS |
|---|---|---|---|---|
| 想定用途 | 試用と開発。実データには不向き | 小規模チーム、社内ツール | プラットフォームチームを持つ企業 | 自社のクラウドアカウントで運用したいチーム |
| 構成要素 | エンジン、データベース、小さな埋め込みモデル。原本はローカルボリューム、検索はデータベース内 | エンジン、データベース、ベクトルインデックス、オブジェクトストレージ、任意の TLS プロキシ | API とワーカーのレプリカ。マネージドデータベースとストレージは各自用意 | Fargate サービス、マネージドデータベース、オブジェクトストレージ、ロードバランサー |
| 起動方法 | [3 つのコマンド](#クイックスタート) | [`./scripts/self-host.sh up`](docs/self-hosting.md#docker-compose-one-machine)（または手順ごとに `init`、`docker compose up -d --wait`、`docker compose run --rm -T bootstrap` の順に実行） | [2 つの Secret を作成後、`helm install`](docs/self-hosting.md#kubernetes) | [スタックをデプロイ後、初回タスクを 3 つ実行](docs/self-hosting.md#aws) |
| モデル | 小さなローカル埋め込みモデルと代替の回答モデル。キー不要 | 小さなローカル埋め込みモデル。チャットモデルは `./scripts/self-host.sh models` で追加 | `config` で指定するエンドポイント。指定するまでは共通する語による検索 | スタックのパラメーターで指定するエンドポイント。指定するまでは共通する語による検索 |
| 制約 | 単一プロセス。密ベクトル検索は検索スコープあたり最大約 50,000 チャンクまで、それを超えるとテキスト検索のみ | 単一マシン。ワーカープロセスの追加が可能 | API とワーカーを個別にスケール可能 | `VectorIndexUrl` 指定時は Kubernetes と同等。未指定時はスターターと同じ密ベクトル検索の上限（スコープあたり約 50,000 チャンク） |
| ガイド | [スターター](docs/self-hosting.md#starter) | [Docker Compose](docs/self-hosting.md#docker-compose-one-machine) | [Kubernetes](docs/self-hosting.md#kubernetes) | [AWS](docs/self-hosting.md#aws) |

<details><summary>対応プラットフォーム</summary>

| プラットフォーム | スターターと Compose | 状況 |
|---|---|---|
| macOS、Apple silicon、Docker Desktop | 対応 | メンテナーが動作確認済み（スターターおよび Compose） |
| Linux x86-64 | 対応 | 変更ごとに CI のクイックスタートジョブで実行 |
| Linux arm64 | 対応 | arm64 向けイメージをビルド済み。エンドツーエンドは未テスト |
| Windows 11（WSL 2 と Docker Desktop） | 動作見込み | 未テスト |
| Kubernetes 1.28 以降 | Helm チャート | CI でレンダリングと検証を実施済み。CI は `values-minimal.yaml` のみで kind クラスタにインストール |

</details>

## Mirabase Cloud

Mirabase Cloud は、同じエンジンと API をホスト型サービスとして [mirabase.io](https://mirabase.io) で提供しています。エンジンは利用状況のテレメトリを一切送信しません。セルフホスティングとホスト型サービスの違いは [docs/editions.md](docs/editions.md) にまとめています。セルフホスト環境は試用版ではありません。自分で設定しない限り、保存容量や月間書き込み数の上限はありません。

## インテグレーション

| カテゴリ | 内容 |
|---|---|
| エージェントクライアント | `/mcp` の MCP サーバー。Claude Code、Codex、Cursor、Windsurf、VS Code、Claude Desktop 向けの設定とインストーラー（[integrations/mcp](integrations/mcp/)）。スキルとフックを備えたエージェントプラグイン（[mirabase/skills](https://github.com/mirabase/skills)） |
| SDK | TypeScript（`@mirabase/sdk`）、Python（`mirabase`）、Go、および Space をマウントして同期する Go 製 CLI（[docs/sdks.md](docs/sdks.md#cli)） |
| TypeScript フレームワーク | Vercel AI SDK、LangChain.js、LangGraph.js、OpenAI Agents SDK、Mastra |
| Python フレームワーク | LangChain、LangGraph、LlamaIndex、OpenAI Agents SDK、CrewAI |
| サンプル | ファイルとのチャット、ブランチレビュー、ユーザーごとのメモリ、リサーチアシスタント、コーディングエージェント用メモリ（[examples](examples/README.md)） |

このチェックアウトから SDK と CLI をビルドする手順は [docs/sdks.md](docs/sdks.md) を、フレームワークアダプタについては [integrations/README.md](integrations/README.md) を参照してください。

## Mirabase の拡張

Mirabase は次の方法で拡張できます。HTTP API（`/v2`。`GET /v2/openapi.yaml` と、エージェント向けの `GET /llms.txt` で記述）、MCP サーバー（`/mcp`。ツールセットと、`/mcp/lean` のより小さなインターフェース）、Space に保存するスキル、Claude Code プラグイン（[mirabase/skills](https://github.com/mirabase/skills)。設定は [docs/mcp.md](docs/mcp.md#claude-code)）、変更フィードと Webhook、モデルプロバイダープラグイン（[docs/providers.md](docs/providers.md)）。手順と、まだ拡張できない部分は [docs/architecture.md](docs/architecture.md#extending-mirabase) にあります。

## まだ用意されていないもの

現在はプレリリースです。このリポジトリからの正式リリースはまだなく、Web インターフェースはなく、API は変更される可能性があります。全項目:

<details><summary>現時点で足りないもの</summary>

- **このリポジトリからのリリースは未公開です。** npm の `@mirabase/sdk` 0.4.0 と PyPI の `mirabase` 0.4.0 はこのリポジトリの公開前にリリースされたものであり、現在のソースコードの方が新しく、初回リリースは 0.11.0 になる予定です。それまでは、このチェックアウトから SDK をビルドして合わせてください（[docs/sdks.md](docs/sdks.md)）。CLI と MCP サーバーはリリース候補版が npm にあります（`npm install -g @mirabase/cli@next`、`npx @mirabase/mcp@next install`）。エンジンのイメージも未公開のため、Compose ファイルはこのチェックアウトからビルドします。
- **Web インターフェースはありません。** セルフホスト環境は API、CLI、SDK から操作します。
- **Kubernetes と AWS にはバックアップ用のコマンドがありません。** `./scripts/self-host.sh backup`、`restore`、`doctor` はスターターと単一マシン構成に対応しています。Kubernetes と AWS では、クラウドのスナップショットでバックアップしてください（[セルフホスティング](docs/self-hosting.md#backups)）。
- **未テストのデプロイ先。** CI は Helm チャートを `values-minimal.yaml` のみで kind クラスタにインストールします。それ以外の値（オブジェクトストレージとベクトルインデックスを使うデフォルト構成など）はクラスタ上でまだ実行されていません。Windows も未テストです。
- **公開中のベンチマークは以前の計測結果です。** [docs/benchmarks.md](docs/benchmarks.md) に記載された数値は、[docs/measuring.md](docs/measuring.md) のすべてのルールをまだ満たしていません。LoCoMo の実行にはホールドアウト分割がなく、評価ハーネスと各問の出力もまだこのリポジトリに含まれていません。この手法に沿った再実行の結果でこれらを置き換えます。
- **API は 1.0 未満です。** マイナーバージョン間で変更される可能性があります（[docs/versioning.md](docs/versioning.md)）。

</details>

## ロードマップと機能リクエスト

次に何を作るべきか教えてください。公開ロードマップ [mirabase.io/roadmap](https://mirabase.io/roadmap) では、進行中のもの、計画中のもの、コミュニティから要望されたものを確認でき、望む方向性に投票できます。すでに決まっている方向性は [docs/roadmap.md](docs/roadmap.md) にあります。

- **機能をリクエストする:** [Feature request](https://github.com/mirabase/mirabase/issues/new?template=feature_request.yml) を作成してください。まず解決したい課題を、次に Mirabase にしてほしいことを書いてください。
- **まだアイデアの段階なら:** [Ideas](https://github.com/mirabase/mirabase/discussions/categories/ideas) でディスカッションを始めてください。
- 公開 API やデータモデルの変更は [GOVERNANCE.md](GOVERNANCE.md) の `rfc` プロセスに従います。

## コントリビュート

プルリクエストを歓迎します。当面は、承認されたプルリクエストをメンテナーが取り込み、`landed` ラベルを付けてクローズします。作成者は共同作成者として記録されます（[理由](CONTRIBUTING.md#how-approved-pull-requests-reach-main-for-now)）。[特に手伝ってほしい分野](CONTRIBUTING.md#where-help-is-most-wanted)、受け付けない変更、環境構築、実行すべきテスト、レビューの流れについては [CONTRIBUTING.md](CONTRIBUTING.md) を参照してください。issue やプルリクエストにどのくらいで返信があるかは [triage.md](docs/community/triage.md) にあります。Claude Code や Codex を使っている場合は [AGENTS.md](AGENTS.md) が自動で読み込まれるため、実装したい内容を伝えれば、このリポジトリの構成、コマンド、ルールを踏まえて作業を始められます。

## コミュニティ

- 質問、アイデア、事例共有: [Discussions](https://github.com/mirabase/mirabase/discussions)
- バグ報告と機能要望: [Issues](https://github.com/mirabase/mirabase/issues)
- セキュリティ報告: [SECURITY.md](SECURITY.md)（公開 Issue には投稿しないでください）
- ユーザーやメンテナーとのチャット: [Discord](https://discord.gg/6ABG3vbdn5)
- mirabase.io とコンソールのデザイントークン、コンポーネント、スタイルガイド: [mirabase/design-system](https://github.com/mirabase/design-system)
- コントリビュート関連: [CONTRIBUTING.md](CONTRIBUTING.md) · [行動規範](CODE_OF_CONDUCT.md) · [ガバナンス](GOVERNANCE.md)
- Mirabase が役に立ったら、リポジトリにスターを付けてください。ほかの人が見つけやすくなります

## ライセンス

[Apache License 2.0](LICENSE)。[NOTICE](NOTICE) もあわせて参照してください。このライセンスには Mirabase の名称とロゴは含まれません。詳細は [TRADEMARKS.md](TRADEMARKS.md) を確認してください。
