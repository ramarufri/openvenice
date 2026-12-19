# RunPod ワーカー（Qwen-Image 2.1 対応）

OpenVenice の画像ツールで「RunPod」を選んだときに使う、Serverless ワーカーのイメージと準備の手順です。

## なぜカスタムイメージが必要か

標準の worker-comfyui（5.11.0）は ComfyUI 0.34.0 を同梱していますが、
Qwen-Image 2.1 のノード `TextEncodeQwenImage21` は ComfyUI 0.37.0 以降にしかありません。
そこで、公式の [runpod-workers/worker-comfyui](https://github.com/runpod-workers/worker-comfyui) のソース（5.11.0）を、
ComfyUI だけ 0.47.4 に変えてビルドします（ハンドラ・起動スクリプト・モデルパス設定は公式のまま）。
Docker Hub の `runpod/worker-comfyui:5.11.0-base` は公開されていないため、ソースからビルドしています。
Qwen Image Edit 2509 / 2511 は標準イメージでも動きますが、2.1 はこのイメージが必要です。

## 手順

### 1. イメージをビルドする（GitHub Actions）

`.github/workflows/worker-image.yml` が、このワークフローの変更を master に push したとき（または Actions 画面から手動実行したとき）に
イメージをビルドし、`ghcr.io/ramarufri/openvenice-worker` に push します。RunPod の GitHub 連携は使いません。

1. フォークしたリポジトリでは Actions が最初は無効なので、GitHub の **Actions** タブで有効にする。
2. Actions → `worker-image` → **Run workflow** で実行する（30〜60 分ほど）。
3. 初回の push 後、GitHub のプロフィール → **Packages** → `openvenice-worker` → Package settings で
   Visibility を **Public** にする（非公開のままだと RunPod がイメージを取得できない）。
4. 使うイメージは `ghcr.io/ramarufri/openvenice-worker:comfyui-<バージョン>-cu130`（例 `comfyui-0.47.4-cu130`）。
   PyTorch は CUDA 13 用（cu130）のビルドを使います（ComfyUI は CUDA 13 未満だと大幅に遅くなると警告するため）。
   cu130 はホストのドライバー 580 以上が必要なので、このイメージを使うエンドポイントは **最小 CUDA バージョンを 13.0** にしてください
   （アプリが自動作成するエンドポイントは `RUNPOD_MIN_CUDA` で設定済み）。以前の CUDA 12.8 版は `comfyui-0.47.4` のタグで残っています。

RunPod コンソールの GitHub 連携（Serverless → New Endpoint → GitHub Repo）でビルドする方法もありますが、
アカウント連携に失敗する場合があるためこちらを標準にしています。

### 2. テンプレートのイメージを差し替える

アプリが自動作成するエンドポイントは、テンプレート `RUNPOD_TEMPLATE_ID`（`src/lib/runpod-client.ts`）から作られます。
現在は Serverless テンプレート `openvenice-comfyui-qwen21`（`5jh3qn0i48`、イメージ `ghcr.io/ramarufri/openvenice-worker:comfyui-0.47.4`）です。
イメージを更新したときは、このテンプレートの Container Image を新しいタグに変更します。
（エンドポイントに付属するテンプレートは API から更新できないため、独立したテンプレートを使っています）
既存のエンドポイント（手動で作ったもの）を使う場合は、そのエンドポイントのイメージも同じものに更新します。

### 3. モデルファイルを Network Volume に置く

Network Volume（`RUNPOD_VOLUME_ID`、EU-RO-1）に、下のフォルダとファイル名のまま置きます。
ワーカーが読むのは `models/unet/`・`models/clip/`・`models/vae/`・`models/loras/` など
（公式の `src/extra_model_paths.yaml`）で、`models/diffusion_models/` や `models/text_encoders/` は読まれません。
ワーカーからは `/runpod-volume/models/...`、ボリュームを付けた Pod からは `/workspace/models/...` に見えます。
ファイル名はコード（`RUNPOD_EDIT_MODELS`）と完全に一致している必要があります。

**Qwen-Image 2.1 UC Omni / Omni Turbo**

| フォルダ | ファイル名 |
|---|---|
| `models/unet/` | `qwen-image-2.1-step90000-FP8-comfy.safetensors` |
| `models/clip/` | `qwen3vl_8b_int8_convrot.safetensors` |
| `models/vae/` | `qwen_image_2.1_vae_bf16.safetensors` |
| `models/loras/` | `chatrlabs-omni-turbo-8step-fp32.safetensors`（Turbo のみ） |

**追加 LoRA（任意、2.1 用）**

アプリの RunPod 設定（Edit・Generate 共通）の「LoRAs」で、**ファイル名を入れて自由に追加**できます。行ごとにオン／オフと強さ（-2〜2）を設定でき、複数を上から順に重ねがけします。設定はブラウザに保存されます。

LoRA を追加する手順：

1. ファイル（`.safetensors`、Qwen-Image 2.1 用）を Network Volume の `models/loras/` に置く（サブフォルダも可）。
   ボリュームを付けた一時的な CPU Pod を作り、`wget -O /workspace/models/loras/<名前>.safetensors <URL>` で保存してから Pod を削除する、など。
2. アプリの「+ Add LoRA」で、そのファイル名（`models/loras/` からの相対パス）を入力する。
3. 強さは作者の推奨値から始め、0.1〜0.2 ずつ調整する。

「Sampling」では Sampler / Scheduler / Steps / CFG を上書きできます（空欄・Auto はモデルの既定値。下の表の LoRA が有効なら、その推奨サンプラー）。
2.1 以外（Flux・SDXL・Qwen-Image 初代など）用の LoRA は効きません。ファイル名が違うとジョブがエラーになります。

既知の LoRA（入力候補に出ます。`RUNPOD_LORA_PRESETS`）：

| フォルダ | ファイル名 | 内容 |
|---|---|---|
| `models/loras/` | `NSFW_Qwen_by_TheseAlpacas_V2.safetensors` | 「NSFW LORA \| Qwen Image 2.1」v2.0（TheseAlpacas、Civitai モデル 2958918 / バージョン 3357315、76 MB）。推奨：強さ 0.8、er_sde + beta、25 ステップ以上 |

**Qwen Image Edit 2509 / 2511**（Hugging Face の Comfy-Org 配布物）

| フォルダ | ファイル名 |
|---|---|
| `models/unet/` | `qwen_image_edit_2509_fp8_e4m3fn.safetensors` |
| `models/unet/` | `qwen_image_edit_2511_fp8mixed.safetensors` |
| `models/clip/` | `qwen_2.5_vl_7b_fp8_scaled.safetensors` |
| `models/vae/` | `qwen_image_vae.safetensors` |

置き方の例：ボリュームを付けた安い CPU/GPU Pod を一時的に作り、`wget` や `huggingface-cli download` で上のフォルダに保存してから Pod を削除する。

### 4. 動作確認

OpenVenice の画像ツールで RunPod を選び、2.1 のモデルで 1 枚編集する。
初回はワーカーの起動とモデル読み込みで数分かかります。
失敗したら RunPod コンソールのエンドポイントのログで次を確認します。

- `TextEncodeQwenImage21` が見つからない → イメージが手順 1 のものになっていない
- モデルファイルが見つからない → 手順 3 のフォルダかファイル名が違う

## 注意

- `worker-image` ブランチは古い master から分かれているため、ブランチごとマージしないこと
  （自動エンドポイント作成・削除の機能が消える）。
- ComfyUI のバージョンを変えるときは `.github/workflows/worker-image.yml` の `COMFYUI_VERSION` を変更する。
  master に入ると自動で再ビルドされる。新しいタグ（`comfyui-<バージョン>`）でテンプレートを差し替える。
