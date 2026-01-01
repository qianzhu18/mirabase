<p align="center"><img src="docs/assets/brand/mirabase-banner-dark.webp" alt="Mirabase" width="600"></p>

<p align="center">
  <a href="https://github.com/mirabase/mirabase/actions/workflows/ci.yml"><img src="https://github.com/mirabase/mirabase/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/mirabase/mirabase/discussions"><img src="https://img.shields.io/github/discussions/mirabase/mirabase" alt="Discussions"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License: Apache-2.0"></a>
  <a href="https://discord.gg/6ABG3vbdn5"><img src="https://img.shields.io/badge/chat-Discord-5865F2.svg" alt="Discord"></a>
</p>

<p align="center"><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.es.md">Español</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a></p>

**Mirabase는 오픈 소스 Agentic Dropbox입니다. AI 에이전트에게 파일 시스템, 지식 베이스, 장기 메모리를 제공하는 하나의 셀프 호스팅 엔진입니다.** 메모리 서비스, 파일 스토리지, RAG 파이프라인을 따로 엮을 필요가 없습니다. 에이전트는 REST 또는 MCP로 파일과 대화를 씁니다. Mirabase는 모든 쓰기에 버전을 매기고 검색할 수 있게 색인하며 메모리를 추출합니다. 각 메모리는 근거가 된 파일 버전과 문장을 인용하며, 파일이 바뀌면 그에 맞춰 바뀝니다([다른 제품과 비교](https://mirabase.io/compare)).

컨텍스트 컴파일러를 한 번 호출하면 작업에 필요한 내용을 토큰 예산 안에서 돌려줍니다. LoCoMo 테스트에서는 전체 대화를 보낼 때보다 입력 토큰이 82% 적었고, 정확도는 그 96%였습니다([벤치마크](#벤치마크)). 직접 운영하는 인프라에서 실행되며, 작업 파일을 보관하고 세션이 바뀌어도 결정 사항을 기억하는 에이전트를 위한 것입니다.

| 하고 싶은 일 | 시작할 곳 |
| --- | --- |
| Claude Code나 Codex가 세션이 바뀌어도 기억하게 하기 | [mirabase/skills](https://github.com/mirabase/skills): Claude Code 플러그인, Codex용 `AGENTS.md` 섹션 포함 |
| API로 에이전트 만들기 | [빠른 시작](#빠른-시작), 그다음 [코드에서 사용하기](#코드에서-사용하기) |
| 직접 운영하는 인프라에서 실행하기 | [셀프 호스팅](docs/self-hosting.md) |
| Mem0, Zep, Letta에서 옮겨 오기 | [@mirabase/migrate](integrations/migrate/)(초기 단계): 각 서비스에서 내보내거나 저장한 JSON을 가져옵니다 |

> [!NOTE]
> 프리릴리스: 0.11.0이 아직 배포되지 않았으므로 빠른 시작에서는 현재 체크아웃에서 엔진을 빌드하며(처음 한 번, 10~15분), API는 아직 바뀔 수 있습니다. 자세한 내용은 [아직 준비되지 않은 것](#아직-준비되지-않은-것)을 참고하세요.

[빠른 시작](#빠른-시작) · [에이전트 연결하기](#에이전트-연결하기) · [동작 방식](#동작-방식) · [벤치마크](#벤치마크) · [문서](docs/README.md) · [셀프 호스팅](docs/self-hosting.md) · [로드맵](ROADMAP.md)

<img alt="터미널 녹화: 데모가 파일을 작성하고 If-Match로 수정하며, 두 버전을 모두 보여 주고 수정된 버전에서 추출된 메모리 목록을 출력한 다음 해당 버전을 인용해 질문에 답합니다." src="docs/assets/demo.gif" width="820">

<sub>이 데모는 파일의 "Friday"를 "Monday"로 수정하며, 추출된 메모리들과 답변 모두 수정된 버전을 인용합니다. 대체 모델이 포함된 스타터에서 <code>docs/assets/record-demo.sh</code>로 녹화했으며 2배속으로 재생됩니다.</sub>

## 왜 Mirabase인가

- **메모리, 파일 시스템, 지식 베이스를 하나의 엔진으로.** 에이전트의 작업 파일, 검색 가능한 지식, 장기 메모리를 하나의 저장소에 두고 하나의 API(REST와 MCP)로 다룹니다. 메모리 서비스, 파일 스토리지, RAG 파이프라인을 따로 이어 붙일 필요가 없습니다.
- **이력이 남는 파일.** 에이전트는 경로를 기준으로 파일을 쓰며, 변경할 때마다 조회, 차이 비교, 복원이 가능한 불변 버전이 생성되고 브랜치, 스냅샷, 휴지통도 함께 지원합니다. 텍스트, Markdown, PDF, Office 문서, 웹 페이지를 파싱하며, OCR 및 전사를 설정하면 이미지와 오디오도 파싱합니다.
- **출처를 인용하는 메모리.** 파일과 대화에서 추출된 메모리는 근거가 되는 파일 버전과 문장을 인용하며, 메모리를 직접 기록할 수도 있습니다. 추출과 답변에는 모델 엔드포인트가 필요하며, 스타터에는 대체 모델이 포함되어 있습니다.
- **수정을 따라가는 메모리.** 파일이 바뀌면 변경되지 않은 문장과 연결된 메모리는 즉시 새 버전으로 이동하고, 수정된 텍스트에서 나온 메모리는 백그라운드 작업이 교체합니다. 사실이 바뀌면("파리에 거주" 이후 "베를린으로 이사") 기존 메모리는 `replaced_by`와 함께 이력에 남고, 조회 시에는 현재 값이 먼저 반환됩니다.
- **토큰 비용을 줄이는 컨텍스트 컴파일러.** 컨텍스트 컴파일러(`POST /v2/retrieval/context`)를 한 번 호출하면 작업에 필요한 구절, 메모리, 파일을 설정한 토큰 예산에 맞춰 컴파일합니다. LoCoMo 테스트에서는 전체 대화를 전달할 때보다 입력 토큰을 82% 덜 사용하면서 정확도의 96%를 유지했습니다([벤치마크](#벤치마크)).
- **근거가 없으면 기권하는 답변, 되돌릴 수 있는 잊기.** `POST /v2/retrieval/answer`는 파일 버전을 인용하며, 저장된 내용 중 답변을 뒷받침할 근거가 없으면 `status: "abstained"`를 반환합니다. 메모리를 잊기 처리하면 즉시 숨겨지며, 기본적으로 30일 이내에 복원할 수 있지만, 지우면 영구적으로 삭제됩니다.
- **개방적이고 모듈식이며 확장하기 쉽습니다.** Apache-2.0. 모델, 임베딩, 리랭커, OCR, 전사는 타입이 지정된 포트 뒤에 있어 OpenAI 호환 엔드포인트나 Ollama를 쓰거나 플러그인을 추가할 수 있습니다. 밀집 검색은 Qdrant에서 실행하거나, 소규모 배포에서는 PostgreSQL 안에서 실행합니다. 파일은 S3 호환 스토리지 또는 로컬 디스크에 저장하며, SDK, CLI, 프레임워크 통합도 이 저장소에 있습니다. [Mirabase 확장하기](docs/architecture.md#extending-mirabase)를 참고하세요.

## 빠른 시작

직접 운영하고 싶지 않다면 [Mirabase Cloud](https://mirabase.io/?utm_source=github&utm_medium=readme&utm_campaign=oss)가 같은 엔진과 API를 호스팅 서비스로 제공합니다.

사전 요구 사항:

- Git
- Docker Engine 20.10 이상과 Compose 2.24 이상(macOS는 Docker Desktop, OrbStack 또는 Colima, Linux는 `docker-ce`와 `docker-compose-plugin`), Docker 메모리 6 GiB와 여유 디스크 12 GB
- Bash 호환 셸(Windows에서는 Docker Desktop 연동 WSL 2를 사용하세요. 아직 테스트되지 않았습니다)
- `curl` 및 [docs/mcp.md](docs/mcp.md)의 키 관련 명령에 필요한 `jq`
- 실행하는 데 모델 API 키나 로컬 Node.js 설치는 필요 없습니다. 스타터는 Docker에서 실행되며 작은 로컬 임베딩 모델과 내장 대체 답변 모델을 사용합니다([코드에서 사용하기](#코드에서-사용하기)의 예제에는 Node.js 24와 pnpm, 또는 Python이나 Go가 필요합니다). 전체 목록은 [필요한 것](docs/self-hosting.md#what-you-need)에 있고 `./scripts/self-host.sh doctor --starter`가 확인해 줍니다

아직 배포된 엔진 이미지가 없으므로 처음 실행할 때 현재 체크아웃에서 `mirabase-engine:local`을 빌드하며 10~15분 걸립니다(이후 실행에서는 이 이미지를 재사용하며, 체크아웃을 업데이트한 뒤에는 `--build`를 붙여 실행하세요). 처음 실행할 때 작은 임베딩 모델(610 MiB)도 한 번 내려받으므로 키 없이도 의미 기반 검색이 됩니다. 명령 세 줄로 엔진과 데이터베이스를 시작하고 API URL과 키를 셸에 불러옵니다.

```bash
git clone https://github.com/mirabase/mirabase.git && cd mirabase
docker compose -f compose.quickstart.yml up -d --wait
eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)"
```

첫 릴리스부터는 [`scripts/install.sh`](scripts/install.sh)가 명령 하나(`curl -fsSL https://raw.githubusercontent.com/mirabase/mirabase/main/scripts/install.sh | sh`)로 클론과 시작을 대신합니다. 최신 릴리스를 `./mirabase`에 내려받고, 게시된 엔진 이미지로 스타터를 시작한 뒤, 다음에 실행할 `eval` 명령과 데모 명령을 출력합니다. Docker, `curl`, `tar`만 있으면 되고 `sudo`는 쓰지 않습니다.

데모를 실행하면 파일 작성, 수정, 변경 내역 비교, 메모리 추출, 인용 답변 과정을 한 번에 볼 수 있습니다.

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

4단계를 보면 파일이 수정된 뒤 추출된 메모리는 변경된 문장을 포함하고 새 버전(`ver_b1d0…`)을 인용합니다. 5단계의 답변도 같은 버전을 인용합니다.

REST API를 직접 사용해 보려면 파일을 작성한 뒤 검색해 보세요.

```bash
curl -fsS -X PUT "$MIRABASE_API_URL/v2/spaces/default/files?path=/notes/plan.md" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: text/markdown" \
  --data-binary 'We ship on Friday. Tina owns the launch.'

curl -fsS -X POST "$MIRABASE_API_URL/v2/retrieval/search" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: application/json" \
  -d '{"query": "who owns the launch"}'
```

검색 응답에는 작성 시 발급된 `version_id`와 함께 `/notes/plan.md`가 반환됩니다. 명령이 실패하면 `docker compose -f compose.quickstart.yml logs engine`으로 원인을 확인할 수 있습니다. `up`이 `port is already allocated`로 멈추면 다른 프로그램이 4010 포트를 쓰고 있는 것입니다. `compose.quickstart.yml` 옆의 `.env` 파일에 `MIRABASE_PORT=4020`을 추가하고 `up`을 다시 실행하세요. `MIRABASE_PORT`를 바꾼 뒤에는 `eval` 줄을 다시 실행하세요. 새 포트가 들어간 주소를 출력합니다.

스타터의 대체 모델은 가장 잘 일치하는 문장을 그대로 인용해 답합니다. 따라서 버전과 인용 정보는 엔진에서 나오고, 문장 표현은 대체 모델의 동작을 반영합니다. 실제 모델을 연결하려면 셸에서 제공자 키 하나(`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, …)를 export하거나 Ollama를 실행한 뒤 `./scripts/setup-models.sh`를 실행하세요. `.env`를 쓰고 엔진을 다시 시작한 다음 각 모델을 실제로 호출해 확인합니다([설정 가이드](docs/configuration.md#models)). 스타터를 중지하려면 `docker compose -f compose.quickstart.yml down`을 실행합니다(데이터와 키까지 삭제하려면 `-v` 추가).

스타터는 Mirabase를 써 보기 위한 것이며 실제 데이터용이 아닙니다. 데이터베이스 비밀번호가 고정되어 있고 평문 HTTP를 사용하므로 `127.0.0.1`에서만 쓰세요. 실제 데이터에는 [단일 머신 스택](docs/self-hosting.md#docker-compose-one-machine)을 사용하세요. `env` 명령이 출력하는 `MIRABASE_API_KEY`는 루트 키입니다. 그 셸에서 코딩 에이전트를 시작하지 말고 에이전트마다 전용 키를 발급하세요([docs/mcp.md](docs/mcp.md#give-the-agent-its-own-key)).

## 코드에서 사용하기

0.11.0이 배포되기 전까지는 현재 체크아웃에서 SDK를 설치하세요([docs/sdks.md](docs/sdks.md)). 클라이언트는 위의 `env` 명령으로 불러온 스타터의 URL과 키를 자동으로 읽습니다.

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

## 에이전트 연결하기

엔진은 `$MIRABASE_API_URL/mcp`에서 MCP 엔드포인트를 제공합니다. 각 에이전트에는 필요한 Space와 폴더로만 범위가 제한된 전용 키를 발급하세요([docs/mcp.md](docs/mcp.md#give-the-agent-its-own-key)). 루트 키는 키 발급을 포함한 테넌트 전체 권한을 가지므로 장기 실행 클라이언트에 넣으면 안 됩니다. 에이전트 키를 `AGENT_KEY`에 설정한 뒤 클라이언트에 서버를 추가하세요.

**Claude Code**

```bash
claude mcp add --transport http mirabase "$MIRABASE_API_URL/mcp" \
  --header "Authorization: Bearer $AGENT_KEY"
```

**Codex**는 키 자체가 아니라 환경 변수 이름을 저장하므로, Codex를 실행할 셸에서 `AGENT_KEY`를 export하세요.

```bash
codex mcp add mirabase --url "$MIRABASE_API_URL/mcp" --bearer-token-env-var AGENT_KEY
```

`/mcp?toolsets=core,memory`는 core 및 memory 도구만 노출해 에이전트가 연결할 때마다 불러오는 도구 정의를 약 40% 줄여 줍니다([벤치마크](docs/benchmarks.md#mcp-tool-definition-tokens)). [docs/mcp.md](docs/mcp.md#connect-a-client)에는 Cursor, Claude Desktop 등 다른 클라이언트의 연결 절차, 각 클라이언트에 미리 설치되어 있어야 하는 것, 그리고 대화를 저장하는 Claude Code 플러그인이 정리되어 있습니다(플러그인은 위의 `claude mcp add` 명령 대신 사용하며, 함께 사용하지 마세요). 셀프 호스팅 엔진은 API 키만 허용합니다. OAuth 로그인만 제공하는 커넥터는 연결할 수 없습니다.

<details><summary>Claude Code 또는 Codex로 자동 설정하기</summary>

빈 디렉터리에서 Claude Code 또는 Codex를 열고 아래 프롬프트를 붙여 넣으세요.

```text
https://github.com/mirabase/mirabase 저장소를 클론하고 새로 생성된 mirabase 디렉터리로 이동한 뒤
AGENTS.md 파일을 읽으세요. 해당 문서의 "If you were asked to set Mirabase up for someone" 섹션에
설명된 대로 이 머신에 Mirabase를 설정하세요. 사전 요구 사항을 확인하고, Docker Compose로
스타터 스택을 시작하고, API URL과 키를 불러온 뒤 데모를 실행하세요.
그다음 어떤 MCP 클라이언트를 사용하는지, 에이전트가 읽기만 할 수 있는지 쓰기도 할 수 있는지 물어보세요.
docs/mcp.md 문서를 따라 해당 권한의 전용 API 키를 만들어 클라이언트를 로컬 MCP 서버에 연결하고,
클라이언트 목록에 서버가 표시되는지 확인하세요. 루트 키는 절대 클라이언트 설정에 넣지 말고,
키 전체를 출력하지도 마세요.
각 단계를 설명하고, 명령이 실패하면 중단한 뒤 원인을 설명하세요.
```

</details>

## 동작 방식

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/layers-dark.svg">
  <img alt="Space의 네 개 계층: 에이전트가 파일과 대화를 쓰면 버전 관리되는 파일로 저장되고, 파싱 및 색인되어 지식이 되며, 파일 버전과 문장을 인용하는 메모리로 추출됩니다. 컨텍스트 컴파일러는 이 세 계층을 모두 활용해 작업당 인용이 포함된 하나의 컨텍스트 팩을 토큰 예산 안에 맞춰 반환합니다." src="docs/assets/layers-light.svg" width="680">
</picture>

하나의 Space는 같은 데이터 위에 네 개 계층을 쌓아 올리며, 각 계층은 이전 계층 위에 구축됩니다.

1. **버전 관리 파일**: 경로, 불변 버전, 브랜치, 휴지통.
2. **추출된 지식**: 각 버전을 파싱하고 청크로 나누어 표를 포함한 전문 검색과 벡터 검색용으로 색인.
3. **출처가 있는 메모리**: 파일과 대화에서 추출한 사실로, 각각 파일 버전과 문장을 인용.
4. **컨텍스트 컴파일러**: 세 계층 모두에서 가져와 호출자 접근 권한을 재확인하고 토큰 예산에 맞춘, 작업당 하나의 인용 포함 컨텍스트 팩.

계층마다 18초짜리 영상(영어)이 하나씩 있고, 파일을 수정하면 어떤 일이 일어나는지 보여 주는 영상이 하나 더 있습니다.

<img alt="영상: 에이전트 세 개가 하나의 Space를 공유하며, 각자 자기 키와 역할을 가집니다. 코더는 코드를 바로 쓰고, 리서처가 계획을 수정한 내용은 승인을 기다리며, 모든 변경은 변경 피드에 기록되고, 파일 하나가 이전 버전으로 되돌려집니다." src="docs/assets/films/01-file-system.gif" width="820">

<img alt="영상: 선택 기능인 지식 맵이 Space의 사실을 주제별로 묶고, 같은 사람과 회사를 언급하는 파일을 연결하고, 중복 문서와 대체된 계약서를 표시하고, 모델 없이 표의 열을 합산한 뒤, launch.md 버전 2를 인용하는 사실을 반환합니다." src="docs/assets/films/02-knowledge-base.gif" width="820">

<img alt="영상: 채팅 문장이 출처를 인용하는 메모리가 됩니다. 베를린에서 리스본으로 이사한 뒤 베를린 메모리는 이력에 남고, 조회 시에는 리스본이 반환됩니다. 전화번호를 잊어 달라고 요청하면 되돌릴 수 있는 방식으로 그 번호가 숨겨지고, 새 세션은 저장된 선호 설정을 사용합니다." src="docs/assets/films/03-memory.gif" width="820">

<img alt="영상: 작업의 컨텍스트가 4,000 토큰 예산보다 많고, POST /v2/retrieval/context가 그 예산 안에서 인용이 포함된 컨텍스트 팩을 만듭니다. LoCoMo에서 Claude Haiku가 답변할 때 질문당 입력 토큰은 전체 대화의 31,299개 대신 5,510개이고, 정확도는 86.10% 대비 82.92%입니다." src="docs/assets/films/04-context-compiler.gif" width="820">

<img alt="영상: launch.md가 버전 1로 작성되고 바로 검색할 수 있게 됩니다. 사실과 메모리가 추출되며 각각 버전 1을 인용합니다. 금요일을 월요일로 고치면 바뀌지 않은 메모리는 버전 2로 옮겨지고 금요일 메모리는 대체됩니다. 그래서 언제 출시하는지에 대한 답은 launch.md 버전 2를 인용한 월요일입니다." src="docs/assets/films/05-files-to-memory.gif" width="820">

내부 구조:

- **역할을 나누는 단일 엔진 프로세스.** 하나의 Node.js 엔진(`apps/mirabase-engine`)이 `/v2`, `/mcp`, 백그라운드 작업을 모두 처리합니다. `MIRABASE_ROLE`로 `ingest`, `retriever`, `worker`를 선택하며, 설정하지 않으면 세 역할을 모두 수행합니다.
- **상태와 작업을 맡는 PostgreSQL.** PostgreSQL이 파일, 버전, 청크, 메모리, 작업 큐를 저장합니다. 테넌트 간 행 수준 보안을 적용하며 별도의 메시지 브로커는 필요하지 않습니다.
- **원본 파일과 벡터.** 원본 파일은 오브젝트 스토리지나 로컬 디렉터리에 저장됩니다. 밀집 벡터는 벡터 인덱스에 저장되며, 스타터에서는 PostgreSQL에 저장됩니다.
- **HTTP 엔드포인트로 연결하는 모델.** 임베딩, 리랭킹, 채팅 모델은 선택적 HTTP 엔드포인트로 연동합니다.
- **반환 전 권한 재확인.** 검색 후보는 결과를 반환하기 전에 PostgreSQL에서 호출자의 접근 권한과 최신 버전 여부를 다시 확인합니다.

**왜 파일 중심인가.** Mirabase는 원본 파일을 단일 진실 공급원으로 삼아 거기서 버전, 검색 구절, 메모리를 파생합니다. 정책 파일의 기간을 14일에서 30일로 수정하면 인용 문장이 바뀌지 않은 메모리는 즉시 새 버전으로 이동합니다. 바뀐 텍스트와 연결된 메모리는 다시 정제되어 단일 트랜잭션으로 교체되며, 업데이트가 오지 않으면 기본적으로 6시간의 유예 기간 뒤 만료 처리됩니다. 파일을 삭제하면 관련 메모리가 숨겨지고, 복원하면 다시 나타나며, 완전 삭제하면 다른 출처가 뒷받침하지 않는 한 함께 제거됩니다.

쓰기부터 잊기까지의 메모리 수명 주기, 요청 처리 경로, 저장소 구조, 확장 방법은 [docs/architecture.md](docs/architecture.md)를 참고하세요. 코딩 에이전트라면 [AGENTS.md](AGENTS.md)를 확인하면 됩니다.

## 벤치마크

LoCoMo, 질문 1,540개:

| 시스템 | 정확도 |
| --- | --- |
| Mirabase (구버전 v1 API, 자체 실행) | 82.21% |
| MemOS | 80.76% |
| Mem0 | 64.20% |

세 시스템 모두 동일한 평가 프레임워크(EverOS)에서 동일한 답변 모델인 gpt-4.1-mini로 실행되었으며, gpt-4o-mini로 채점되었습니다(MemOS와 Mem0의 경우 추가 채점 모델 두 개와 평균을 냈습니다). 설정 및 유의 사항: [docs/benchmarks.md](docs/benchmarks.md).

### 입력 토큰

모델에 전체 대화를 전달하는 것과 비교해 Mirabase는 입력 토큰을 82% 덜 사용하고 정확도의 96%를 유지합니다(LoCoMo, Claude Haiku 답변).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/token-chart-dark.svg">
  <img alt="LoCoMo에서 Claude Haiku가 답변할 때의 질문당 입력 토큰 막대 차트: 프롬프트에 전체 대화 포함, 정확도 86.10%에서 31,299 토큰; Mirabase 컨텍스트(deep 티어, 4,000 토큰 예산), 정확도 82.92%에서 5,510 토큰." src="docs/assets/token-chart-light.svg" width="820">
</picture>

| 구성(LoCoMo, Claude Haiku 답변) | 정확도 | 질문당 입력 토큰 |
| --- | --- | --- |
| 프롬프트에 전체 대화 포함 | 86.10% | 31,299 |
| Mirabase 컨텍스트(deep 티어, 4,000 토큰 예산) | 82.92% | 5,510 |

입력 토큰은 지침, 질문, 컨텍스트를 포함한 전체 답변 프롬프트를 기준으로 계산합니다. 토큰 비교는 이 저장소의 `/v2` API에서 실행했고(2026-12-02), 첫 번째 표(1,540문항)는 이전 v1 API에서 실행했습니다. LoCoMo에는 홀드아웃 분할이 없으며, 하네스와 질문별 출력도 아직 이 저장소에 없습니다([설정과 유의 사항](docs/benchmarks.md)).

## 배포

네 가지 방식 모두 같은 이미지와 같은 마이그레이션을 사용하며, 드라이버와 레플리카 수만 다릅니다. 단일 머신에서는 `./scripts/self-host.sh up` 명령 하나로 전체 Docker Compose 스택을 설정하고 시작할 수 있습니다. 0.11.0 릴리스 전까지는 배포된 이미지가 없으므로, Kubernetes와 AWS에서는 [현재 체크아웃에서 이미지를 빌드](docs/self-hosting.md#build-the-image)해 접근 가능한 레지스트리에 푸시해야 합니다.

| | 스타터 | 단일 머신 | Kubernetes | AWS |
|---|---|---|---|---|
| 대상 | 체험과 개발, 실제 데이터에는 부적합 | 소규모 팀, 사내 도구 | 플랫폼 팀이 있는 기업 | 자체 클라우드 계정을 쓰려는 팀 |
| 구성 | 엔진, 데이터베이스, 작은 임베딩 모델, 로컬 볼륨 원본 저장, 데이터베이스 내 검색 | 엔진, 데이터베이스, 벡터 인덱스, 오브젝트 스토리지, 선택적 TLS 프록시 | API 및 워커 레플리카, 사용자 관리형 데이터베이스 및 스토리지 | Fargate 서비스, 관리형 데이터베이스, 오브젝트 스토리지, 로드 밸런서 |
| 시작 | [명령 세 줄](#빠른-시작) | [`./scripts/self-host.sh up`](docs/self-hosting.md#docker-compose-one-machine) (또는 단계별로: `init`, `docker compose up -d --wait`, 그다음 `docker compose run --rm -T bootstrap`) | [Secret 두 개 생성 후 `helm install`](docs/self-hosting.md#kubernetes) | [스택 배포 후 1회성 작업 세 가지 실행](docs/self-hosting.md#aws) |
| 모델 | 작은 로컬 임베딩 모델과 대체 답변 모델, 키 불필요 | 작은 로컬 임베딩 모델, 채팅 모델은 `./scripts/self-host.sh models`로 추가 | `config`에 지정하는 엔드포인트, 지정 전에는 공통 단어 기반 검색 | 스택 파라미터로 지정하는 엔드포인트, 지정 전에는 공통 단어 기반 검색 |
| 한계 | 단일 프로세스; 검색 범위당 약 50,000개 청크까지 밀집 검색, 초과 시 텍스트 전용 검색 | 단일 머신, 워커 프로세스 추가 가능 | API와 워커를 독립적으로 확장 | `VectorIndexUrl` 사용 시 Kubernetes와 동일. 미사용 시 스타터 밀집 검색 한계(범위당 약 50,000개 청크) 적용 |
| 가이드 | [스타터](docs/self-hosting.md#starter) | [Docker Compose](docs/self-hosting.md#docker-compose-one-machine) | [Kubernetes](docs/self-hosting.md#kubernetes) | [AWS](docs/self-hosting.md#aws) |

<details><summary>지원 플랫폼</summary>

| 플랫폼 | 스타터 및 Compose | 상태 |
|---|---|---|
| macOS, Apple silicon, Docker Desktop | 지원 | 메인테이너가 직접 실행 확인(스타터 및 Compose) |
| Linux x86-64 | 지원 | 변경 사항마다 CI 빠른 시작 작업에서 실행 |
| Linux arm64 | 지원 | arm64용 이미지 빌드됨. 종단 간 테스트는 미실시 |
| Windows 11(WSL 2 및 Docker Desktop) | 동작 예상 | 테스트되지 않음 |
| Kubernetes 1.28 이상 | Helm 차트 | CI에서 렌더링 및 검증 완료. CI는 `values-minimal.yaml`로만 kind 클러스터에 설치 |

</details>

## Mirabase Cloud

Mirabase Cloud는 같은 엔진과 API를 [mirabase.io](https://mirabase.io)에서 호스팅 서비스로 제공합니다. 엔진은 사용량 텔레메트리를 전송하지 않습니다. 셀프 호스팅과 호스팅 서비스의 차이는 [docs/editions.md](docs/editions.md)에서 확인할 수 있습니다. 셀프 호스팅 배포는 체험판이 아닙니다. 직접 설정하지 않는 한 저장 용량이나 월간 쓰기 횟수 한도가 없습니다.

## 연동

| 분류 | 포함 항목 |
|---|---|
| 에이전트 클라이언트 | `/mcp`의 MCP 서버, Claude Code, Codex, Cursor, Windsurf, VS Code, Claude Desktop용 설정과 설치 스크립트([integrations/mcp](integrations/mcp/)), 스킬과 훅이 포함된 에이전트 플러그인([mirabase/skills](https://github.com/mirabase/skills)) |
| SDK | TypeScript(`@mirabase/sdk`), Python(`mirabase`), Go 및 Space를 마운트하고 동기화하는 Go CLI([docs/sdks.md](docs/sdks.md#cli)) |
| TypeScript 프레임워크 | Vercel AI SDK, LangChain.js, LangGraph.js, OpenAI Agents SDK, Mastra |
| Python 프레임워크 | LangChain, LangGraph, LlamaIndex, OpenAI Agents SDK, CrewAI |
| 예제 | 파일 기반 채팅, 브랜치 리뷰, 사용자별 메모리, 리서치 어시스턴트, 코딩 에이전트용 메모리([예제](examples/README.md)) |

현재 체크아웃에서 SDK와 CLI를 빌드하는 방법은 [docs/sdks.md](docs/sdks.md)를, 프레임워크 어댑터는 [integrations/README.md](integrations/README.md)를 참고하세요.

## Mirabase 확장하기

Mirabase는 다음 방법으로 확장할 수 있습니다. HTTP API(`/v2`, `GET /v2/openapi.yaml`과 에이전트용 `GET /llms.txt`로 설명), MCP 서버(`/mcp`, 툴셋과 `/mcp/lean`의 더 작은 인터페이스), Space에 저장하는 스킬, Claude Code 플러그인([mirabase/skills](https://github.com/mirabase/skills), 설정은 [docs/mcp.md](docs/mcp.md#claude-code)), 변경 피드와 웹훅, 모델 제공자 플러그인([docs/providers.md](docs/providers.md)). 방법과 아직 확장할 수 없는 부분은 [docs/architecture.md](docs/architecture.md#extending-mirabase)에 있습니다.

## 아직 준비되지 않은 것

지금은 사전 릴리스 단계입니다. 이 저장소의 정식 릴리스가 아직 없고, 웹 인터페이스가 없으며, API가 바뀔 수 있습니다. 전체 목록:

<details><summary>현재 없는 것</summary>

- **이 저장소의 정식 릴리스가 아직 없습니다.** npm의 `@mirabase/sdk` 0.4.0과 PyPI의 `mirabase` 0.4.0은 이 저장소가 공개되기 전에 배포되었습니다. 여기의 소스가 더 최신이며 첫 릴리스는 0.11.0입니다. 그전까지는 버전을 맞추기 위해 현재 체크아웃에서 SDK를 빌드하세요([docs/sdks.md](docs/sdks.md)). CLI와 MCP 서버는 릴리스 후보가 npm에 있습니다(`npm install -g @mirabase/cli@next`, `npx @mirabase/mcp@next install`). 배포된 엔진 이미지도 아직 없어 Compose 파일은 현재 체크아웃에서 직접 빌드합니다.
- **웹 인터페이스가 없습니다.** 셀프 호스팅 환경은 API, CLI, SDK로 운영합니다.
- **Kubernetes와 AWS용 백업 명령이 없습니다.** `./scripts/self-host.sh backup`, `restore`, `doctor`는 스타터와 단일 머신 스택을 지원합니다. Kubernetes와 AWS에서는 클라우드 제공업체의 스냅샷으로 백업하세요([셀프 호스팅](docs/self-hosting.md#backups)).
- **테스트하지 않은 배포 대상.** CI는 Helm 차트를 `values-minimal.yaml`로만 kind 클러스터에 설치합니다. 그 밖의 값(오브젝트 스토리지와 벡터 인덱스를 쓰는 기본 구성 등)은 아직 클러스터에서 실행해 보지 않았습니다. Windows도 테스트되지 않았습니다.
- **공개된 벤치마크는 이전 측정 결과입니다.** [docs/benchmarks.md](docs/benchmarks.md)의 수치는 아직 [docs/measuring.md](docs/measuring.md)의 모든 규칙을 충족하지 않습니다. LoCoMo 실행에는 홀드아웃 분할이 없으며, 평가 하네스와 질문별 출력도 아직 이 저장소에 없습니다. 해당 방법에 따른 재실행 결과로 대체됩니다.
- **API는 1.0 미만 단계입니다.** 마이너 버전 사이에도 변경될 수 있습니다([docs/versioning.md](docs/versioning.md)).

</details>

## 로드맵과 기능 요청

다음에 무엇을 만들지 알려 주세요. 공개 로드맵 [mirabase.io/roadmap](https://mirabase.io/roadmap)에서 진행 중인 기능, 계획된 기능, 커뮤니티가 요청한 기능을 확인하고 원하는 방향에 투표할 수 있습니다. 이미 정해진 방향은 [docs/roadmap.md](docs/roadmap.md)에 있습니다.

- **기능 요청하기:** [Feature request](https://github.com/mirabase/mirabase/issues/new?template=feature_request.yml)를 열어 주세요. 해결하려는 문제를 먼저 적고, 그다음 Mirabase가 무엇을 해 주기를 바라는지 적어 주세요.
- **아직 아이디어 단계라면:** [Ideas](https://github.com/mirabase/mirabase/discussions/categories/ideas)에서 토론을 시작해 주세요.
- 공개 API나 데이터 모델 변경은 [GOVERNANCE.md](GOVERNANCE.md)의 `rfc` 절차를 따릅니다.

## 기여하기

Pull Request를 환영합니다. 당분간은 승인된 Pull Request를 메인테이너가 직접 반영한 뒤 `landed` 레이블을 붙여 닫으며, 작성자는 공동 작성자로 기록됩니다([이유](CONTRIBUTING.md#how-approved-pull-requests-reach-main-for-now)). [가장 도움이 필요한 분야](CONTRIBUTING.md#where-help-is-most-wanted), 받지 않는 변경, 개발 환경 설정, 실행할 테스트, 변경 사항 리뷰 절차는 [CONTRIBUTING.md](CONTRIBUTING.md)를 참고하세요. issue와 Pull Request에 얼마나 빨리 답이 오는지는 [triage.md](docs/community/triage.md)에 있습니다. Claude Code나 Codex를 사용한다면 [AGENTS.md](AGENTS.md)를 자동으로 읽습니다. 만들고 싶은 내용을 말하면 이 저장소의 구조, 명령, 규칙을 바탕으로 작업을 시작합니다.

## 커뮤니티

- 질문, 아이디어, 활용 사례 공유: [Discussions](https://github.com/mirabase/mirabase/discussions)
- 버그 제보 및 기능 요청: [Issues](https://github.com/mirabase/mirabase/issues)
- 보안 취약점 신고: 공개 이슈로 올리지 말고 [SECURITY.md](SECURITY.md)를 따르세요
- 사용자 및 메인테이너와의 대화: [Discord](https://discord.gg/6ABG3vbdn5)
- mirabase.io와 콘솔의 디자인 토큰, 컴포넌트, 스타일 가이드: [mirabase/design-system](https://github.com/mirabase/design-system)
- 기여 안내: [CONTRIBUTING.md](CONTRIBUTING.md) · [행동 강령](CODE_OF_CONDUCT.md) · [거버넌스](GOVERNANCE.md)
- Mirabase가 유용하다면 저장소에 스타를 눌러 주세요. 다른 사람들이 찾는 데 도움이 됩니다

## 라이선스

[Apache License 2.0](LICENSE)을 따릅니다. [NOTICE](NOTICE)도 함께 확인하세요. 이 라이선스는 Mirabase 이름과 로고에는 적용되지 않습니다. 자세한 내용은 [TRADEMARKS.md](TRADEMARKS.md)를 참고하세요.
