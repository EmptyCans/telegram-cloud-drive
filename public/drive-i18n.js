const languages = ["zh", "en", "ko", "ja"];
const messages = new Map([
  ["正在准备上传…",["Preparing upload…","업로드 준비 중…","アップロードを準備しています…"]],
  ["重试",["Retry","다시 시도","再試行"]],
  ["文件夹加载超时，请重试。",["The folder took too long to load. Please retry.","폴더를 불러오는 시간이 초과되었습니다. 다시 시도해 주세요.","フォルダーの読み込みがタイムアウトしました。再試行してください。"]],
  ["预览请求超时，请重新打开或下载原文件。",["Preview timed out. Reopen it or download the original file.","미리보기 시간이 초과되었습니다. 다시 열거나 원본 파일을 다운로드하세요.","プレビューがタイムアウトしました。開き直すか、元のファイルをダウンロードしてください。"]],
  ["在新标签页查看",["Open in new tab","새 탭에서 보기","新しいタブで表示"]],
  ["上级目录",["Parent folders","상위 폴더","上位フォルダー"]],
  ["输入或粘贴文字",["Type or paste text","텍스트를 입력하거나 붙여넣으세요","テキストを入力または貼り付け"]],
  ["发送",["Send","보내기","送信"]],
  ["云盘",["Drive","클라우드 드라이브","クラウドドライブ"]],
  ["公开文件夹",["Shared folder","공유 폴더","共有フォルダー"]],
  ["文件结构",["Folder structure","폴더 구조","フォルダー構成"]],
  ["目录树",["Folder tree","폴더 트리","フォルダーツリー"]],
  ["正在打开文件夹…",["Opening folder…","폴더 여는 중…","フォルダーを開いています…"]],
  ["拖放文件或文件夹，也可粘贴文件上传",["Drop files or folders, or paste files to upload","파일이나 폴더를 끌어 놓거나 파일을 붙여넣으세요","ファイルやフォルダーをドロップするか、ファイルを貼り付けてアップロード"]],
  ["新建文件夹",["New folder","새 폴더","新規フォルダー"]],
  ["上传文件夹",["Upload folder","폴더 업로드","フォルダーをアップロード"]],
  ["上传文件",["Upload files","파일 업로드","ファイルをアップロード"]],
  ["搜索当前目录",["Search this folder","현재 폴더 검색","現在のフォルダーを検索"]],
  ["文件类型",["File type","파일 유형","ファイルの種類"]],
  ["全部类型",["All types","모든 유형","すべての種類"]],
  ["文件夹",["Folder","폴더","フォルダー"]],
  ["图片",["Images","이미지","画像"]],
  ["视频",["Videos","동영상","動画"]],
  ["音频",["Audio","오디오","音声"]],
  ["文档",["Documents","문서","ドキュメント"]],
  ["表格",["Spreadsheets","스프레드시트","スプレッドシート"]],
  ["演示文稿",["Presentations","프레젠테이션","プレゼンテーション"]],
  ["压缩包",["Archives","압축 파일","圧縮ファイル"]],
  ["代码和网页",["Code and web pages","코드 및 웹 페이지","コードとウェブページ"]],
  ["安装包",["Installers","설치 파일","インストーラー"]],
  ["搜索",["Search","검색","検索"]],
  ["目录路径",["Folder path","폴더 경로","フォルダーパス"]],
  ["排序",["Sort","정렬","並べ替え"]],
  ["创建时间 · 最新",["Created · Newest","생성일 · 최신순","作成日時 · 新しい順"]],
  ["创建时间 · 最早",["Created · Oldest","생성일 · 오래된 순","作成日時 · 古い順"]],
  ["名称 · 升序",["Name · Ascending","이름 · 오름차순","名前 · 昇順"]],
  ["名称 · 降序",["Name · Descending","이름 · 내림차순","名前 · 降順"]],
  ["大小 · 从大到小",["Size · Largest","크기 · 큰 순","サイズ · 大きい順"]],
  ["大小 · 从小到大",["Size · Smallest","크기 · 작은 순","サイズ · 小さい順"]],
  ["访问数 · 从多到少",["Views · Highest","조회수 · 많은 순","閲覧数 · 多い順"]],
  ["访问数 · 从少到多",["Views · Lowest","조회수 · 적은 순","閲覧数 · 少ない順"]],
  ["文件视图",["File view","파일 보기","ファイル表示"]],
  ["列表",["List","목록","リスト"]],
  ["网格",["Grid","격자","グリッド"]],
  ["名称",["Name","이름","名前"]],
  ["创建时间",["Created","생성일","作成日時"]],
  ["类型",["Type","유형","種類"]],
  ["大小",["Size","크기","サイズ"]],
  ["访问数",["Views","조회수","閲覧数"]],
  ["访问",["Views","조회","閲覧"]],
  ["向左滚动",["Scroll left","왼쪽으로 스크롤","左へスクロール"]],
  ["向右滚动",["Scroll right","오른쪽으로 스크롤","右へスクロール"]],
  ["操作",["Actions","작업","操作"]],
  ["文件列表",["File list","파일 목록","ファイル一覧"]],
  ["文件",["Files","파일","ファイル"]],
  ["这个文件夹还没有文件。",["This folder is empty.","이 폴더는 비어 있습니다.","このフォルダーは空です。"]],
  ["上一页",["Previous page","이전 페이지","前のページ"]],
  ["下一页",["Next page","다음 페이지","次のページ"]],
  ["在 GitHub 查看项目",["View project on GitHub","GitHub에서 프로젝트 보기","GitHubでプロジェクトを見る"]],
  ["通知",["Notifications","알림","通知"]],
  ["文件上传进度",["Upload progress","업로드 진행 상황","アップロードの進行状況"]],
  ["暂无通知",["No notifications","알림 없음","通知はありません"]],
  ["由 Telegram Cloud Drive 提供",["Powered by Telegram Cloud Drive","Telegram Cloud Drive 제공","Telegram Cloud Drive 提供"]],
  ["下载原文件",["Download original","원본 다운로드","元のファイルをダウンロード"]],
  ["关闭",["Close","닫기","閉じる"]],
  ["上一项",["Previous item","이전 항목","前の項目"]],
  ["下一项",["Next item","다음 항목","次の項目"]],
  ["语言",["Language","언어","言語"]],
  ["下载",["Download","다운로드","ダウンロード"]],
  ["文件夹名称",["Folder name","폴더 이름","フォルダー名"]],
  ["正在准备下载…",["Preparing download…","다운로드 준비 중…","ダウンロードを準備しています…"]],
  ["已交给浏览器下载",["Download sent to browser","브라우저로 다운로드를 전달했습니다","ブラウザーにダウンロードを渡しました"]],
  ["{name}的子目录",["Subfolders of {name}","{name}의 하위 폴더","{name} のサブフォルダー"]],
  ["单个文件不超过 {limit} MiB",["Up to {limit} MiB per file","파일당 최대 {limit} MiB","1 ファイルあたり最大 {limit} MiB"]],
  ["没有找到匹配的文件或文件夹。",["No matching files or folders.","일치하는 파일이나 폴더가 없습니다.","一致するファイルやフォルダーがありません。"]],
  ["第 {page} 页",["Page {page}","{page} 페이지","{page} ページ"]],
  ["文件必须大于 0 字节且不超过 {limit} MiB",["Files must be larger than 0 bytes and at most {limit} MiB.","파일은 0바이트보다 크고 {limit} MiB 이하여야 합니다.","ファイルは 0 バイトより大きく、{limit} MiB 以下である必要があります。"]],
  ["已上传 {done}/{total} 个文件",["Uploaded {done}/{total} files","파일 {done}/{total}개 업로드 완료","{done}/{total} 件のファイルをアップロードしました"]],
  ["已创建 {count} 个文件夹",["Created {count} folders","폴더 {count}개 생성 완료","{count} 件のフォルダーを作成しました"]],
  ["已创建文件夹「{name}」",["Created folder “{name}”","폴더 ‘{name}’ 생성 완료","フォルダー「{name}」を作成しました"]],
  ["公开文件夹链接已失效，请索取新的短链接。",["This shared folder link has expired. Ask for a new link.","공유 폴더 링크가 만료되었습니다. 새 링크를 요청하세요.","共有フォルダーのリンクが失効しました。新しいリンクを入手してください。"]],
  ["文件超过上传限制。",["File exceeds the upload limit.","파일이 업로드 제한을 초과했습니다.","ファイルがアップロード上限を超えています。"]],
  ["请求失败，请稍后重试。",["Request failed. Try again shortly.","요청에 실패했습니다. 잠시 후 다시 시도하세요.","リクエストに失敗しました。しばらくしてから再試行してください。"]],
  ["正在加载预览…",["Loading preview…","미리보기 로딩 중…","プレビューを読み込んでいます…"]],
  ["浏览器无法预览此文件，请下载后打开。",["Your browser cannot preview this file. Download it to open it.","이 파일을 미리 볼 수 없습니다. 다운로드한 후 여세요.","このファイルはプレビューできません。ダウンロードして開いてください。"]],
  ["正在保存 · {name}",["Saving · {name}","저장 중 · {name}","保存中 · {name}"]],
  ["正在上传 {percent}% · {name}",["Uploading {percent}% · {name}","업로드 중 {percent}% · {name}","アップロード中 {percent}% · {name}"]],
  ["网络连接失败，请重试。",["Network error. Try again.","네트워크 오류입니다. 다시 시도하세요.","ネットワークエラーです。再試行してください。"]],
  ["上传已中断。",["Upload was interrupted.","업로드가 중단되었습니다.","アップロードが中断されました。"]],
  ["上传失败（{status}）",["Upload failed ({status}).","업로드 실패 ({status}).","アップロードに失敗しました（{status}）。"]],
  ["管理员登录",["Administrator sign-in","관리자 로그인","管理者ログイン"]],
  ["管理员密钥",["Administrator key","관리자 키","管理者キー"]],
  ["输入管理员密钥",["Enter administrator key","관리자 키 입력","管理者キーを入力"]],
  ["管理员密钥至少 8 个字符。",["The administrator key must be at least 8 characters.","관리자 키는 8자 이상이어야 합니다.","管理者キーは8文字以上必要です。"]],
  ["登录",["Sign in","로그인","ログイン"]],
  ["文件管理",["File management","파일 관리","ファイル管理"]],
  ["根目录",["Root","루트","ルート"]],
  ["根目录的子目录",["Root subfolders","루트 하위 폴더","ルートのサブフォルダー"]],
  ["网盘管理",["Drive management","드라이브 관리","ドライブ管理"]],
  ["链接管理",["Manage links","링크 관리","リンク管理"]],
  ["设置",["Settings","설정","設定"]],
  ["使用帮助",["Help","도움말","ヘルプ"]],
  ["退出登录",["Sign out","로그아웃","ログアウト"]],
  ["批量操作",["Bulk actions","일괄 작업","一括操作"]],
  ["新建目录",["New folder","새 폴더","新規フォルダー"]],
  ["搜索文件或目录",["Search files or folders","파일 또는 폴더 검색","ファイルまたはフォルダーを検索"]],
  ["搜索名称",["Search by name","이름 검색","名前で検索"]],
  ["筛选标签",["Filter by tag","태그로 필터링","タグで絞り込み"]],
  ["全选当前页",["Select this page","현재 페이지 전체 선택","このページをすべて選択"]],
  ["批量移动",["Move selected","선택 항목 이동","選択項目を移動"]],
  ["批量删除",["Delete selected","선택 항목 삭제","選択項目を削除"]],
  ["返回文件",["Back to files","파일로 돌아가기","ファイルに戻る"]],
  ["暂无公开链接。",["No public links yet.","공개 링크가 없습니다.","公開リンクはありません。"]],
  ["公开分享",["Public shares","공개 공유","公開共有"]],
  ["正在加载公开分享…",["Loading public shares…","공개 공유를 불러오는 중…","公開共有を読み込んでいます…"]],
  ["加载更多",["Load more","더 보기","もっと見る"]],
  ["Telegram Cloud Drive · MIT 许可证",["Telegram Cloud Drive · MIT License","Telegram Cloud Drive · MIT 라이선스","Telegram Cloud Drive · MIT ライセンス"]],
  ["目标目录",["Destination folder","대상 폴더","移動先フォルダー"]],
  ["取消",["Cancel","취소","キャンセル"]],
  ["移动",["Move","이동","移動"]],
  ["上传文件和文件夹",["Upload files and folders","파일 및 폴더 업로드","ファイルとフォルダーのアップロード"]],
  ["可以选择、拖放文件或文件夹，也可以粘贴文件。上传文件夹会保留目录结构。",["Choose or drop files or folders, or paste files. Folder uploads preserve the folder structure.","파일이나 폴더를 선택하거나 끌어 놓고, 파일을 붙여넣을 수도 있습니다. 폴더 구조는 유지됩니다.","ファイルやフォルダーを選択またはドロップするか、ファイルを貼り付けます。フォルダー構成は維持されます。"]],
  ["管理和预览",["Manage and preview","관리 및 미리보기","管理とプレビュー"]],
  ["点击文件夹进入目录，点击支持的文件在线预览。用「批量操作」多选、移动或删除。",["Open folders or preview supported files by clicking them. Use Bulk actions to select, move, or delete multiple items.","폴더를 클릭해 열거나 지원되는 파일을 미리 봅니다. 일괄 작업으로 여러 항목을 선택, 이동 또는 삭제하세요.","クリックしてフォルダーを開くか、対応ファイルをプレビューできます。一括操作で複数項目を選択、移動、削除できます。"]],
  ["分享和收集文件",["Share and collect files","파일 공유 및 수집","ファイルの共有と収集"]],
  ["在文件或文件夹的更多菜单中创建分享短链。公开文件夹的访客可以浏览、下载、上传和新建目录。",["Create a short sharing link from the item's action menu. Visitors can browse, download, upload, and create folders in shared folders.","항목의 더보기 메뉴에서 짧은 공유 링크를 만듭니다. 방문자는 공유 폴더에서 탐색, 다운로드, 업로드 및 폴더 생성을 할 수 있습니다.","項目の操作メニューから短い共有リンクを作成します。共有フォルダーでは閲覧、ダウンロード、アップロード、フォルダー作成ができます。"]],
  ["链接管理和设置",["Link management and settings","링크 관리 및 설정","リンク管理と設定"]],
  ["用侧栏的链条图标查看、复制或撤销分享。用齿轮图标修改站点名称和单文件上传上限。",["Use the link icon in the sidebar to view, copy, or revoke links. Use the gear icon to change the site name and upload limit.","사이드바의 링크 아이콘으로 링크를 확인, 복사 또는 취소합니다. 톱니바퀴 아이콘으로 사이트 이름과 업로드 제한을 변경합니다.","サイドバーのリンクアイコンでリンクを表示、コピー、無効化できます。歯車アイコンでサイト名とアップロード上限を変更できます。"]],
  ["站点设置",["Site settings","사이트 설정","サイト設定"]],
  ["站点名称",["Site name","사이트 이름","サイト名"]],
  ["站点描述",["Site description","사이트 설명","サイトの説明"]],
  ["单文件上传上限（MiB）",["Per-file upload limit (MiB)","파일당 업로드 제한(MiB)","ファイルごとのアップロード上限（MiB）"]],
  ["保存",["Save","저장","保存"]],
  ["有效期",["Expiration","유효 기간","有効期限"]],
  ["保留当前有效期",["Keep current expiration","현재 유효 기간 유지","現在の有効期限を維持"]],
  ["1 小时",["1 hour","1시간","1時間"]],
  ["1 天",["1 day","1일","1日"]],
  ["7 天",["7 days","7일","7日"]],
  ["30 天",["30 days","30일","30日"]],
  ["永久",["Never expires","만료 없음","無期限"]],
  ["保存并复制",["Save and copy","저장 및 복사","保存してコピー"]],
  ["新名称",["New name","새 이름","新しい名前"]],
  ["浏览器拦截了新标签页，请允许弹出窗口后重试。",["Allow pop-ups and try again.","팝업을 허용한 후 다시 시도하세요.","ポップアップを許可して再試行してください。"]],
  ["随目录公开",["Shared via folder","폴더를 통해 공유됨","フォルダー経由で共有"]],
  ["已分享",["Shared","공유됨","共有済み"]],
  ["公开",["Public","공개","公開"]],
  ["已过期",["Expired","만료됨","期限切れ"]],
  ["未分享",["Private","비공개","非公開"]],
  ["永久有效",["Never expires","만료 없음","無期限"]],
  ["到期时间",["Expires","만료 시간","有効期限"]],
  ["已复制公开链接",["Public link copied","공개 링크를 복사했습니다","公開リンクをコピーしました"]],
  ["复制公开链接",["Copy public link","공개 링크 복사","公開リンクをコピー"]],
  ["复制分享链接",["Copy share link","공유 링크 복사","共有リンクをコピー"]],
  ["分享",["Share","공유","共有"]],
  ["文件分享",["Shared file","공유 파일","共有ファイル"]],
  ["打开分享",["Open share","공유 열기","共有を開く"]],
  ["复制链接",["Copy link","링크 복사","リンクをコピー"]],
  ["修改有效期",["Change expiration","유효 기간 변경","有効期限を変更"]],
  ["撤销",["Revoke","취소","無効化"]],
  ["撤销链接",["Revoke link","링크 취소","リンクを無効化"]],
  ["已跳过",["Skipped","건너뜀","スキップ済み"]],
  ["更多操作",["More actions","추가 작업","その他の操作"]],
  ["预览",["Preview","미리보기","プレビュー"]],
  ["重命名",["Rename","이름 변경","名前を変更"]],
  ["标签",["Tags","태그","タグ"]],
  ["用逗号分隔标签",["Separate tags with commas","태그를 쉼표로 구분하세요","タグをカンマで区切ってください"]],
  ["删除",["Delete","삭제","削除"]],
  ["删除此目录及所有子项目，并尝试同步删除原始消息？",["Delete this folder and all its contents, and try to delete the original messages?","이 폴더와 모든 하위 항목을 삭제하고 원본 메시지 삭제를 시도할까요?","このフォルダーとすべての内容を削除し、元のメッセージの削除を試みますか？"]],
  ["删除此文件、撤销分享链接，并尝试同步删除原始消息？",["Delete this file, revoke its share link, and try to delete the original message?","이 파일을 삭제하고 공유 링크를 취소한 뒤 원본 메시지 삭제를 시도할까요?","このファイルを削除して共有リンクを無効にし、元のメッセージの削除を試みますか？"]],
  ["全局搜索",["Global search","전체 검색","全体検索"]],
  ["没有符合条件的项目。",["No matching items.","일치하는 항목이 없습니다.","一致する項目がありません。"]],
  ["拖放或粘贴文件，或点击「上传文件」。",["Drop or paste files, or click Upload files.","파일을 끌어 놓거나 붙여넣거나 파일 업로드를 누르세요.","ファイルをドロップまたは貼り付けるか、ファイルをアップロードを選択してください。"]],
  ["正在上传其他文件，请等待当前批次完成。",["An upload is in progress. Wait for it to finish.","업로드가 진행 중입니다. 완료될 때까지 기다려 주세요.","アップロード中です。完了までお待ちください。"]],
  ["退出批量",["Exit bulk selection","일괄 선택 종료","一括選択を終了"]],
  ["所选项目已在目标目录。",["The selected items are already in the destination folder.","선택한 항목이 이미 대상 폴더에 있습니다.","選択した項目はすでに移動先フォルダーにあります。"]],
  ["目录名称",["Folder name","폴더 이름","フォルダー名"]],
  ["设置已保存。其他地区可能稍后更新。",["Settings saved. Other regions may update shortly.","설정이 저장되었습니다. 다른 지역에는 잠시 후 적용될 수 있습니다.","設定を保存しました。他の地域への反映には時間がかかる場合があります。"]],
  ["已将「{name}」移到「{folder}」",["Moved “{name}” to “{folder}”","‘{name}’을(를) ‘{folder}’로 이동했습니다","「{name}」を「{folder}」に移動しました"]],
  ["撤销「{name}」的公开链接？",["Revoke the public link for “{name}”?","‘{name}’의 공개 링크를 취소할까요?","「{name}」の公開リンクを無効にしますか？"]],
  ["已撤销「{name}」的链接",["Revoked the link for “{name}”","‘{name}’의 링크를 취소했습니다","「{name}」のリンクを無効にしました"]],
  ["定位到 {path}",["Go to {path}","{path}(으)로 이동","{path} に移動"]],
  ["已选 {count} 项",["{count} selected","{count}개 선택됨","{count} 件選択中"]],
  ["选择 {name}",["Select {name}","{name} 선택","{name} を選択"]],
  ["删除选中的 {count} 项及其子项目，并尝试同步删除原始消息？",["Delete {count} selected items and their contents, and try to delete the original messages?","선택한 항목 {count}개와 하위 항목을 삭제하고 원본 메시지 삭제를 시도할까요?","選択した {count} 件とその内容を削除し、元のメッセージの削除を試みますか？"]],
  ["持有链接的人可以浏览、下载及上传此文件夹及其子文件夹内的文件。",["Anyone with the link can browse, download, and upload files in this folder and its subfolders.","링크가 있는 사람은 이 폴더와 하위 폴더에서 파일을 탐색, 다운로드 및 업로드할 수 있습니다.","リンクを知っている人は、このフォルダーとサブフォルダーのファイルを閲覧、ダウンロード、アップロードできます。"]],
  ["持有链接的人可以读取此文件。",["Anyone with the link can read this file.","링크가 있는 사람은 이 파일을 읽을 수 있습니다.","リンクを知っている人はこのファイルを閲覧できます。"]],
  ["部分旧文件未记录原始存储位置。只有这些文件确实存放在当前配置的位置时，才点击确定同步删除。",["Some older files have no record of their original location. Confirm only if those files are stored in the currently configured location.","일부 이전 파일의 원본 저장 위치가 기록되지 않았습니다. 현재 설정된 위치에 저장된 경우에만 확인하세요.","一部の古いファイルは元の保存先が記録されていません。現在の設定先に保存されている場合に限り確定してください。"]],
  ["从云盘移除这些旧文件，保留它们的原始消息？",["Remove these older files from the drive and keep their original messages?","이전 파일을 드라이브에서 제거하고 원본 메시지는 유지할까요?","古いファイルをドライブから削除し、元のメッセージを残しますか？"]],
  ["已从云盘移除 {count} 项",["Removed {count} items from the drive","드라이브에서 {count}개를 제거했습니다","ドライブから {count} 件を削除しました"]],
  ["，已确认清除 {count} 条原始消息",["; confirmed deletion of {count} original messages"," · 원본 메시지 {count}개 삭제 확인","。元のメッセージ {count} 件の削除を確認しました"]],
  ["，{count} 条原始消息未确认删除，请到原位置检查",["; check the original location for {count} messages whose deletion could not be confirmed"," · 원본 메시지 {count}개의 삭제를 확인할 수 없습니다. 원래 위치를 확인하세요","。元のメッセージ {count} 件の削除を確認できませんでした。元の場所を確認してください"]],
  ["已删除 {done}/{total} 项",["Deleted {done}/{total} items","{done}/{total}개 삭제 완료","{done}/{total} 件を削除しました"]],
  ["已移动 {done}/{total} 项",["Moved {done}/{total} items","{done}/{total}개 이동 완료","{done}/{total} 件を移動しました"]],
  ["图床",["Image host","이미지 호스팅","画像ホスト"]],
  ["公开图床",["Public image host","공개 이미지 호스팅","公開画像ホスト"]],
  ["公开图床目录",["Public image host folder","공개 이미지 호스팅 폴더","公開画像ホストフォルダー"]],
  ["私有图床目录",["Private image host folder","비공개 이미지 호스팅 폴더","非公開画像ホストフォルダー"]],
  ["随目录图床",["Inherited image host","상위 이미지 호스팅","フォルダー経由の画像ホスト"]],
  ["随上级图床",["Inherited image host","상위 이미지 호스팅","上位から継承中"]],
  ["设为图床",["Enable image host","이미지 호스팅 켜기","画像ホストに設定"]],
  ["开启图床",["Enable image host","이미지 호스팅 켜기","画像ホストを有効化"]],
  ["关闭图床",["Disable image host","이미지 호스팅 끄기","画像ホストを無効化"]],
  ["开启图床权限（仅管理员与授权凭证可上传；公开后访客仅可浏览下载）",["Enable image hosting (admin/token uploads only; public visitors can browse and download)","이미지 호스팅 권한 사용 (관리자/토큰만 업로드 가능, 공개 시 방문자는 보기 및 다운로드만 가능)","画像ホスト権限を有効化（管理者/トークンのみアップロード可、公開時は閲覧とダウンロードのみ）"]],
  ["持有链接的人可以在网页浏览和下载图床图片，不可上传或提取外链。",["Anyone with the link can browse and download images on the page; uploads and direct link extraction are disabled.","링크가 있는 사람은 페이지에서 이미지를 보고 다운로드할 수 있으며 업로드 및 직접 링크 추출은 제한됩니다.","リンクを知っている人はページ上で画像の閲覧とダウンロードが可能ですが、アップロードや直リンク抽出はできません。"]],
  ["已开启「{name}」的图床权限",["Enabled image hosting for “{name}”","‘{name}’의 이미지 호스팅을 활성화했습니다","「{name}」の画像ホスト権限を有効にしました"]],
  ["已关闭「{name}」的图床权限",["Disabled image hosting for “{name}”","‘{name}’의 이미지 호스팅을 비활성화했습니다","「{name}」の画像ホスト権限を無効にしました"]],
  ["图床上传",["Image host upload","이미지 호스팅 업로드","画像ホストアップロード"]],
  ["图床模式",["Image host mode","이미지 호스팅 모드","画像ホストモード"]],
  ["图床目录",["Image host folder","이미지 호스팅 폴더","画像ホストフォルダー"]],
  ["随上级图床目录",["Inherited image host folder","상위 상속 이미지 호스팅 폴더","上位継承の画像ホストフォルダー"]],
  ["仅管理员与授权凭证可上传；支持自动建子目录、打标签与白名单防盗链",["Admin and API token uploads only; supports auto-subfolders, tags, and Referer allowlists","관리자 및 API 토큰으로만 업로드 가능 · 하위 폴더 자동 생성, 태그, Referer 허용 목록 지원","管理者と API トークンのみアップロード可 · サブフォルダー自動作成、タグ、Referer 許可リスト対応"]],
  ["这个图床还没有图片。",["No images in this image host yet.","이 이미지 호스팅에는 아직 이미지가 없습니다.","この画像ホストにはまだ画像がありません。"]],
  ["自动压缩为 WebP",["Auto-compress to WebP","WebP로 자동 압축","WebP に自動圧縮"]],
  ["选择图片",["Choose images","이미지 선택","画像を選択"]],
  ["上传图片",["Upload images","이미지 업로드","画像をアップロード"]],
  ["图床仅支持上传 JPG、PNG、GIF、WebP 或 AVIF 图片",["Image host only accepts JPG, PNG, GIF, WebP, or AVIF images.","이미지 호스팅은 JPG, PNG, GIF, WebP, AVIF 이미지만 지원합니다.","画像ホストは JPG、PNG、GIF、WebP、AVIF 画像のみ対応しています。"]],
  ["复制直链",["Copy direct URL","직접 링크 복사","直リンクをコピー"]],
  ["直链",["Direct URL","직접 링크","直リンク"]],
  ["复制 Markdown",["Copy Markdown","Markdown 복사","Markdown をコピー"]],
  ["复制 HTML",["Copy HTML","HTML 복사","HTML をコピー"]],
  ["复制 BBCode",["Copy BBCode","BBCode 복사","BBCode をコピー"]],
  ["复制图片外链",["Copy image URL","이미지 링크 복사","画像リンクをコピー"]],
  ["已复制图片直链",["Direct image URL copied","이미지 직접 링크를 복사했습니다","画像の直リンクをコピーしました"]],
  ["已复制 Markdown 外链",["Markdown image link copied","Markdown 이미지 링크를 복사했습니다","Markdown 画像リンクをコピーしました"]],
  ["已复制 HTML 外链",["HTML image tag copied","HTML 이미지 태그를 복사했습니다","HTML 画像タグをコピーしました"]],
  ["已复制 BBCode 外链",["BBCode image tag copied","BBCode 이미지 태그를 복사했습니다","BBCode 画像タグをコピーしました"]],
  ["已复制全部图片直链",["Copied all direct image URLs","모든 이미지 직접 링크를 복사했습니다","すべての画像直リンクをコピーしました"]],
  ["已复制全部 Markdown",["Copied all Markdown links","모든 Markdown 링크를 복사했습니다","すべての Markdown リンクをコピーしました"]],
  ["复制全部直链",["Copy all URLs","전체 링크 복사","すべての直リンクをコピー"]],
  ["复制全部 Markdown",["Copy all Markdown","전체 Markdown 복사","すべての Markdown をコピー"]],
  ["图床外链（{count}）",["Image links ({count})","이미지 링크 ({count})","画像リンク（{count}）"]],
  ["图片直链",["Direct image URL","이미지 직접 링크","画像直リンク"]],
  ["清空",["Clear","비우기","クリア"]],
  ["API · 需凭证",["API · Token required","API · 토큰 필요","API · トークン必須"]],
  ["图床 API 地址",["Image host API URL","이미지 호스팅 API 주소","画像ホスト API URL"]],
  ["复制 API",["Copy API","API 복사","API をコピー"]],
  ["API 说明",["API Docs","API 안내","API ガイド"]],
  ["已复制图床 API 地址",["Copied image host API URL","이미지 호스팅 API 주소를 복사했습니다","画像ホスト API URL をコピーしました"]],
  ["图床 API",["Image Host API","이미지 호스팅 API","画像ホスト API"]],
  ["API 接口地址",["API Endpoint URL","API 엔드포인트 주소","API エンドポイント URL"]],
  ["PicGo / ShareX 配置",["PicGo / ShareX Settings","PicGo / ShareX 설정","PicGo / ShareX 設定"]],
  ["API 地址",["API URL","API 주소","API URL"]],
  ["POST 参数名",["POST field name","POST 필드 이름","POST フィールド名"]],
  ["JSON 路径",["JSON path","JSON 경로","JSON パス"]],
  ["自定义请求头",["Custom headers","사용자 지정 헤더","カスタムヘッダー"]],
  ["curl 调用示例",["curl Example","curl 호출 예시","curl 呼び出し例"]],
  ["复制命令",["Copy command","명령어 복사","コマンドをコピー"]],
  ["已复制 curl 命令",["Copied curl command","curl 명령어를 복사했습니다","curl コマンドをコピーしました"]],
  ["图床 API 仅限管理员或授权凭证调用（请在「API 凭证」中创建可随时作废/限额的凭证）。支持通过 path 自动创建子目录，通过 tags 自动打标签。",["Image Host API requires an admin key or API token (manageable with revocation and daily quotas in API Tokens). Supports auto-creating subfolders via path and tagging via tags.","이미지 호스팅 API는 관리자 키 또는 API 토큰이 필요합니다(API 토큰에서 폐기 및 일일 한도 관리 가능). path로 하위 폴더 자동 생성 및 tags 태그 지정을 지원합니다.","画像ホスト API には管理者キーまたは API トークンが必要です（API トークンで無効化・日次上限を管理可能）。path によるサブフォルダー自動作成と tags 付与に対応しています。"]],
  ["子目录（可选，如 2026/12）",["Subfolder (optional, e.g. 2026/12)","하위 폴더 (선택, 예: 2026/12)","サブフォルダー（任意、例: 2026/12）"]],
  ["标签（可选，逗号分隔）",["Tags (optional, comma-separated)","태그 (선택, 쉼표 구분)","タグ（任意、カンマ区切り）"]],
  ["白名单",["Allowlist","허용 목록","許可リスト"]],
  ["防盗链白名单",["Referer allowlist","Referer 허용 목록","Referer 許可リスト"]],
  ["图床 Referer 白名单",["Image Host Referer Allowlist","이미지 호스팅 Referer 허용 목록","画像ホスト Referer 許可リスト"]],
  ["继承上级目录设置",["Inherit parent folder settings","상위 폴더 설정 상속","親フォルダーの設定を継承"]],
  ["允许外嵌的域名（每行或逗号分隔）",["Allowed embed domains (one per line or comma-separated)","허용할 외부 도메인 (줄바꿈 또는 쉼표 구분)","埋め込み許可ドメイン（改行またはカンマ区切り）"]],
  ["白名单：{list}",["Allowlist: {list}","허용 목록: {list}","許可リスト: {list}"]],
  ["上级生效白名单：{list}",["Inherited allowlist: {list}","상위 적용 허용 목록: {list}","上位の有効許可リスト: {list}"]],
  ["未限制（允许所有外嵌与空 Referer）",["Unrestricted (allows all embeds and empty Referer)","제한 없음 (모든 외부 삽입 및 빈 Referer 허용)","制限なし（すべての埋め込みと空 Referer を許可）"]],
  ["已禁止所有外部网站嵌入",["All external embeds blocked","모든 외부 웹사이트 삽입 차단됨","すべての外部埋め込みをブロック"]],
  ["已保存「{name}」的防盗链白名单",["Saved Referer allowlist for “{name}”","‘{name}’의 Referer 허용 목록을 저장했습니다","「{name}」の Referer 許可リストを保存しました"]],
  ["阻断外链",["Block direct link","직접 링크 차단","直リンクをブロック"]],
  ["恢复外链",["Unblock direct link","직접 링크 차단 해제","直リンクのブロック解除"]],
  ["已阻断",["Blocked","차단됨","ブロック中"]],
  ["访问 {count}",["Views {count}","조회 {count}","閲覧 {count}"]],
  ["已阻断「{name}」的外链访问",["Blocked direct link for “{name}”","‘{name}’의 직접 링크 접근을 차단했습니다","「{name}」の直リンクをブロックしました"]],
  ["已恢复「{name}」的外链访问",["Restored direct link for “{name}”","‘{name}’의 직접 링크 접근을 복구했습니다","「{name}」の直リンクを復元しました"]],
  ["重置短码",["Reset short code","단축 코드 재설정","短縮コードをリセット"]],
  ["重置「{name}」的图床短码？旧外链将立即失效并清零访问统计。",["Reset image code for “{name}”? The old link will stop working immediately and view count will reset.","‘{name}’의 이미지 단축 코드를 재설정할까요? 기존 링크는 즉시 무효화되며 조회수가 초기화됩니다.","「{name}」の画像コードをリセットしますか？旧リンクは即座に無効になり、閲覧数はリセットされます。"]],
  ["已重置图床短码并复制新直链",["Reset image code and copied new direct URL","이미지 단축 코드를 재설정하고 새 링크를 복사했습니다","画像コードをリセットして新しい直リンクをコピーしました"]],
  ["API 凭证",["API Tokens","API 토큰","API トークン"]],
  ["API 凭证管理",["API Token Management","API 토큰 관리","API トークン管理"]],
  ["新建凭证",["New token","새 토큰","新規トークン"]],
  ["新建 API 凭证",["New API Token","새 API 토큰","新規 API トークン"]],
  ["编辑 API 凭证",["Edit API Token","API 토큰 편집","API トークンを編集"]],
  ["暂无 API 凭证。",["No API tokens yet.","API 토큰이 없습니다.","API トークンはまだありません。"]],
  ["复制密钥",["Copy token","토큰 복사","トークンをコピー"]],
  ["已复制凭证密钥",["API token copied","API 토큰을 복사했습니다","API トークンをコピーしました"]],
  ["替换密钥",["Rotate","재발급","再発行"]],
  ["作废",["Revoke","폐기","無効化"]],
  ["启用",["Activate","활성화","有効化"]],
  ["启用中",["Active","활성","有効"]],
  ["已作废",["Revoked","폐기됨","無効"]],
  ["仅图床",["Image host only","이미지 호스팅 전용","画像ホスト専用"]],
  ["全网盘",["Full drive","전체 드라이브","全ドライブ"]],
  ["关闭上传 API",["Upload API off","업로드 API 끄기","アップロード API オフ"]],
  ["上传 API 权限",["Upload API permission","업로드 API 권한","アップロード API 権限"]],
  ["仅限图床上传",["Image host only","이미지 호스팅만 허용","画像ホストのみ"]],
  ["全网盘外部上传（含图床）",["Full drive external upload (incl. image host)","전체 드라이브 외부 업로드 (이미지 포함)","全ドライブ外部アップロード（画像ホスト含む）"]],
  ["关闭上传 API（仅限 WebDAV）",["Disable upload API (WebDAV only)","업로드 API 끄기 (WebDAV 전용)","アップロード API 無効（WebDAV 専用）"]],
  ["WebDAV 权限",["WebDAV permission","WebDAV 권한","WebDAV 権限"]],
  ["不允许访问",["Disabled","허용 안 함","許可しない"]],
  ["只读（播放器 / 浏览）",["Read-only (Players / Browse)","읽기 전용 (플레이어 / 탐색)","読み取り専用（プレーヤー / 閲覧）"]],
  ["读写（Rclone / 笔记同步）",["Read & write (Rclone / Note sync)","읽기/쓰기 (Rclone / 노트 동기화)","読み書き（Rclone / ノート同期）"]],
  ["WebDAV 只读",["WebDAV read-only","WebDAV 읽기 전용","WebDAV 読み取り専用"]],
  ["WebDAV 读写",["WebDAV read/write","WebDAV 읽기/쓰기","WebDAV 読み書き"]],
  ["WebDAV 挂载地址：{url}（用户名任意如 drive，密码填凭证密钥或管理员密钥；绑定默认目录时仅可访问该目录）",["WebDAV URL: {url} (any username e.g. drive, password = token or admin key; scoped to bound folder if set)", "WebDAV 주소: {url} (사용자 이름 예: drive, 비밀번호 = 토큰 또는 관리자 키; 기본 폴더 지정 시 해당 폴더로 제한)", "WebDAV URL: {url}（ユーザー名は drive 等任意、パスワードはトークンまたは管理者キー；既定フォルダー指定時はそのフォルダーに限定）"]],
  ["已拦截系统垃圾文件，禁止创建或上传",["System junk files are blocked from upload or creation.","시스템 임시/정크 파일 업로드 및 생성이 차단되었습니다.","システム不要ファイルの作成・アップロードはブロックされました。"]],
  ["同目录下已存在同名项目",["An item with the same name already exists in this folder.","같은 폴더에 동일한 이름의 항목이 이미 있습니다.","同じフォルダー内に同名の項目が既に存在します。"]],
  ["同目录下已存在同名文件，无法创建目录",["A file with the same name already exists in this folder.","같은 폴더에 동일한 이름의 파일이 이미 있어 폴더를 만들 수 없습니다.","同じフォルダー内に同名ファイルがあるためフォルダーを作成できません。"]],
  ["目标目录已存在同名项目",["An item with the same name already exists in the destination folder.","대상 폴더에 동일한 이름의 항목이 이미 있습니다.","移動先フォルダーに同名の項目が既に存在します。"]],
  ["此目录为公开图床，调用无需任何密钥，支持表单（file）或二进制流直接上传并返回图片外链。",["This is a public image host folder. No API key is required. Upload via multipart form (file) or raw binary body to get image links.","이 폴더는 공개 이미지 호스팅입니다. 키 없이 멀티파트 폼(file) 또는 바이너리로 업로드해 이미지 링크를 받을 수 있습니다.","このフォルダーは公開画像ホストです。キー不要でマルチパートフォーム（file）またはバイナリを送信し、画像リンクを取得できます。"]],
  ["此目录为私有图床，仅限本人上传，请在请求头携带 Authorization: Bearer <管理员密钥>。",["This is a private image host folder. Pass Authorization: Bearer <admin key> in the request header.","비공개 이미지 호스팅 폴더입니다. 요청 헤더에 Authorization: Bearer <관리자 키>를 포함하세요.","非公開画像ホストです。リクエストヘッダーに Authorization: Bearer <管理者キー> を指定してください。"]],
  ["私有图床接口需要携带 Bearer 密钥",["Private image host API requires a Bearer key.","비공개 이미지 호스팅 API는 Bearer 키가 필요합니다.","非公開画像ホスト API には Bearer キーが必要です。"]],
  ["图床密钥无效",["Invalid image host key.","유효하지 않은 이미지 호스팅 키입니다.","画像ホストのキーが無効です。"]],
  ["图床接口地址已失效",["This image host API URL has expired.","이미지 호스팅 API 주소가 만료되었습니다.","この画像ホスト API URL は無効です。"]],
  ["该公开目录未开启图床权限",["Image hosting is not enabled for this shared folder.","이 공유 폴더에는 이미지 호스팅 권한이 켜져 있지 않습니다.","この共有フォルダーでは画像ホスト権限が有効になっていません。"]],
  ["管理员登录",["Admin sign-in","관리자 로그인","管理者ログイン"]],
  ["管理后台",["Admin","관리자","管理画面"]],
  ["返回首页",["Back to home","홈으로 돌아가기","ホームに戻る"]],
  ["返回公开分享",["Back to public shares","공개 공유로 돌아가기","公開共有に戻る"]],
  ["密钥源自部署环境变量 ADMIN_TOKEN，至少 8 个字符。",["Uses your deployment ADMIN_TOKEN secret (at least 8 characters).","배포 환경 변수 ADMIN_TOKEN 값이며 최소 8자 이상이어야 합니다.","デプロイ環境変数 ADMIN_TOKEN の値で、8文字以上が必要です。"]],
  ["显示密钥",["Show key","키 표시","キーを表示"]],
  ["隐藏密钥",["Hide key","키 숨기기","キーを隠す"]],
  ["正在验证会话…",["Verifying session…","세션 확인 중…","セッションを確認中…"]],
  ["链接",["Links","링크","リンク"]],
  ["凭证",["Tokens","토큰","トークン"]],
  ["帮助",["Help","도움말","ヘルプ"]],
  ["退出",["Sign out","로그아웃","サインアウト"]],
  ["目录",["Folders","폴더","フォルダー"]],
  ["目录树",["Folder tree","폴더 트리","フォルダーツリー"]],
  ["筛选",["Filter","필터","絞り込み"]],
  ["清除筛选",["Clear filters","필터 지우기","絞り込みを解除"]],
  ["复制地址",["Copy URL","주소 복사","URL をコピー"]],
  ["已复制 WebDAV 地址",["Copied WebDAV URL","WebDAV 주소를 복사했습니다","WebDAV URL をコピーしました"]],
  ["分享路径与状态",["Shared path & status","공유 경로 및 상태","共有パスとステータス"]],
  ["WebDAV 挂载端点",["WebDAV endpoint","WebDAV 엔드포인트","WebDAV エンドポイント"]],
  ["用户名任意（如 drive），密码填凭证或管理员密钥",["Any username (e.g. drive); password = token or admin key","사용자 이름 임의 (예: drive), 비밀번호 = 토큰 또는 관리자 키","ユーザー名は任意（例: drive）、パスワードはトークンまたは管理者キー"]],
  ["全盘搜索文件或目录",["Search entire drive","전체 드라이브 검색","ドライブ全体を検索"]],
  ["全盘搜索名称",["Search all names","전체 이름 검색","ドライブ全体から名前検索"]],
  ["正在全盘搜索：{term}",["Searching entire drive: {term}","전체 드라이브 검색 중: {term}","ドライブ全体を検索中: {term}"]],
  ["输入文字保存为 .txt 文件",["Type or paste text to save as a .txt file","텍스트를 입력하거나 붙여넣어 .txt 파일로 저장",".txt ファイルとして保存するテキストを入力または貼り付け"]],
  ["文本便签",["Text note","텍스트 메모","テキストメモ"]],
  ["保存文本",["Save text","텍스트 저장","テキストを保存"]],
  ["单文件上限 {limit} MiB",["Max {limit} MiB per file","파일당 최대 {limit} MiB","1ファイル最大 {limit} MiB"]],
  ["正在加载更多…",["Loading more…","더 불러오는 중…","さらに読み込み中…"]],
  ["此图床目录对访客仅开放浏览与下载，禁止上传或提取外链。",["This public image host allows browsing and downloading only; uploads and direct link extraction are disabled.","이 공개 이미지 호스팅 폴더는 보기 및 다운로드만 허용되며 업로드와 직접 링크 추출은 제한됩니다.","この公開画像ホストでは閲覧とダウンロードのみ可能で、アップロードや直リンク抽出はできません。"]],
  ["移动到…",["Move to…","이동…","移動…"]],
  ["保存标签",["Save tags","태그 저장","タグを保存"]],
  ["输入标签后按回车或点击添加",["Type a tag and press Enter or Add","태그를 입력하고 Enter 또는 추가를 누르세요","タグを入力して Enter または追加を押してください"]],
  ["添加",["Add","추가","追加"]],
  ["最多设置 {max} 个标签，每个不超过 {len} 个字符。",["Up to {max} tags, max {len} chars each.","최대 {max}개 태그, 각 {len}자 이하.","最大 {max} 個、各 {len} 文字まで。"]],
  ["单个标签不能超过 {len} 个字符。",["Each tag must be at most {len} characters.","각 태그는 {len}자 이하여야 합니다.","各タグは {len} 文字以内にしてください。"]],
  ["最多只能设置 {max} 个标签。",["You can set at most {max} tags.","태그는 최대 {max}개까지 설정할 수 있습니다.","タグは最大 {max} 個まで設定できます。"]],
  ["目录名称不能为空。",["Folder name cannot be empty.","폴더 이름을 입력하세요.","フォルダー名を入力してください。"]],
  ["正在删除 {done}/{total} 项…",["Deleting {done}/{total}…","삭제 중 {done}/{total}…","削除中 {done}/{total}…"]],
  ["正在移动 {done}/{total} 项…",["Moving {done}/{total}…","이동 중 {done}/{total}…","移動中 {done}/{total}…"]],
  ["已取消剩余任务（已完成 {done}/{total} 项）",["Cancelled remaining items ({done}/{total} completed)","나머지 작업 취소됨 ({done}/{total} 완료)","残りの処理をキャンセルしました（{done}/{total} 件完了）"]],
  ["确定撤销链接？",["Revoke public link?","공개 링크를 취소할까요?","公開リンクを無効にしますか？"]],
  ["确定阻断外链？",["Block direct link?","직접 링크를 차단할까요?","直リンクをブロックしますか？"]],
  ["阻断后该图片的 /i/ 直链将立即返回 403，外部引用文章中的图片将无法加载（可随时恢复）。",["The /i/ direct URL will immediately return 403 and embedded images will stop loading (reversible anytime).","차단 시 /i/ 직접 링크는 즉시 403을 반환하며 외부 문서 이미지가 표시되지 않습니다(언제든 복구 가능).","ブロックすると /i/ 直リンクは即座に 403 を返し、外部の埋め込み画像が表示されなくなります（いつでも解除可能）。"]],
  ["确定作废凭证？",["Revoke API token?","API 토큰을 폐기할까요?","API トークンを無効化しますか？"]],
  ["作废后使用该凭证的客户端（如 PicGo / Rclone）将立即被拒绝访问（可随时重新启用）。",["Clients using this token (e.g. PicGo, Rclone) will immediately lose access (reversible anytime).","폐기 시 이 토큰을 사용하는 클라이언트(PicGo, Rclone 등)의 접근이 즉시 차단됩니다(언제든 재활성화 가능).","無効化するとこのトークンを使うクライアント（PicGo / Rclone 等）のアクセスが即座に拒否されます（いつでも再有効化可能）。"]],
  ["确定永久删除？",["Delete permanently?","영구 삭제할까요?","完全に削除しますか？"]],
  ["确定删除选中项目？",["Delete selected items?","선택한 항목을 삭제할까요?","選択した項目を削除しますか？"]],
  ["永久删除",["Delete permanently","영구 삭제","完全に削除"]],
  ["永久删除 {count} 项",["Delete {count} items","{count}개 영구 삭제","{count} 件を完全に削除"]],
  ["部分旧文件未记录原始位置",["Original message location missing","원본 메시지 위치 미기록","元メッセージの保存先が未記録"]],
  ["仅从云盘移除（保留原消息）",["Remove from drive only (keep original messages)","드라이브에서만 제거 (원본 메시지 유지)","ドライブからのみ削除（元メッセージを残す）"]],
  ["同时尝试清理当前频道消息",["Also try deleting from current channel","현재 채널 메시지도 함께 삭제 시도","現在のチャンネルメッセージも削除を試みる"]],
  ["此操作不可撤销。除云盘目录与索引外，相关公开链接与图床直链也会失效，并尝试清理 Telegram 原始消息。",["This cannot be undone. Drive entries, share links, and direct image links will stop working, and Telegram cleanup will be attempted.","이 작업은 되돌릴 수 없습니다. 드라이브 항목과 공유/이미지 링크가 즉시 무효화되며 원본 메시지 삭제를 시도합니다.","この操作は取り消せません。ドライブ項目や共有・画像リンクは無効になり、元メッセージの削除を試みます。"]],
  ["确认降级为普通公开目录？",["Convert to writable shared folder?","일반 공개 폴더로 전환할까요?","通常の公開フォルダーに変更しますか？"]],
  ["警告：关闭图床权限后，当前公开链接将允许所有访客向该目录上传文件与新建子目录。",["Warning: Disabling image host mode lets any visitor with the share link upload files and create subfolders here.","경고: 이미지 호스팅을 끄면 공유 링크를 가진 모든 방문자가 이 폴더에 파일을 업로드하고 하위 폴더를 만들 수 있습니다.","警告：画像ホスト権限を無効にすると、共有リンクを持つすべての訪問者がファイルのアップロードやサブフォルダー作成を行えるようになります。"]],
  ["确认关闭图床",["Disable image host","이미지 호스팅 끄기","画像ホストを無効にする"]],
  ["确定关闭密钥横幅？",["Hide secret banner?","비밀 키 배너를 닫을까요?","シークレットバナーを閉じますか？"]],
  ["关闭后系统将无法再次显示明文密钥；如未复制保存，之后只能点击「替换密钥」重新生成。",["Once closed, the plaintext secret cannot be viewed again. You will need to rotate the token if it was not saved.","닫으면 평문 키를 다시 볼 수 없습니다. 저장하지 않았다면 나중에 키를 재발급해야 합니다.","閉じると平文キーは二度と表示できません。保存していない場合はキーの再発行が必要になります。"]],
  ["我已保存，关闭",["I saved it, close","저장했으니 닫기","保存済み・閉じる"]],
  ["手动复制链接",["Copy manually","직접 복사","手動コピー"]],
  ["当前环境无法自动写入剪贴板，请复制下方内容：",["Clipboard access is unavailable. Copy the text below:","클립보드에 자동 복사할 수 없습니다. 아래 내용을 복사하세요:","クリップボードに自動コピーできません。以下をコピーしてください："]],
  ["完成",["Done","완료","完了"]],
  ["已生成新凭证密钥（仅展示一次，请立即复制保存）",["New API token secret generated (shown once — copy now)","새 API 토큰 키가 생성되었습니다 (1회만 표시 — 지금 복사하세요)","新しい API トークンが生成されました（1回のみ表示・今すぐコピー）"]],
  ["已替换凭证密钥（仅展示一次，旧密钥已失效）",["API token rotated (shown once — previous secret revoked)","API 토큰이 재발급되었습니다 (1회만 표시 — 이전 키 무효화됨)","API トークンが再発行されました（1回のみ表示・旧キーは無効）"]],
  ["凭证与配额",["Token & quota","토큰 및 할당량","トークン・上限"]],
  ["凭证密钥",["Token secret","토큰 키","トークンキー"]],
  ["凭证名称",["Token name","토큰 이름","トークン名"]],
  ["请输入凭证名称",["Please enter a token name.","토큰 이름을 입력하세요.","トークン名を入力してください。"]],
  ["例如：博客 PicGo",["e.g. Blog PicGo","예: 블로그 PicGo","例: ブログ用 PicGo"]],
  ["默认目标目录（可选）",["Default folder (optional)","기본 폴더 (선택)","既定フォルダー（任意）"]],
  ["不绑定默认目录（调用时按路径或目录 ID 指定）",["Any folder (specify path or folder ID on upload)","지정 안 함 (요청 시 경로 또는 폴더 ID 지정)","指定なし（リクエスト時にパスまたは ID で指定）"]],
  ["每日上传次数上限（留空不限）",["Daily upload count limit (blank = unlimited)","일일 업로드 횟수 제한 (비우면 무제한)","1日のアップロード回数上限（空欄で無制限）"]],
  ["每日上传流量上限 MiB（留空不限）",["Daily bandwidth limit MiB (blank = unlimited)","일일 업로드 용량 제한 MiB (비우면 무제한)","1日のアップロード容量上限 MiB（空欄で無制限）"]],
  ["不限",["Unlimited","무제한","無制限"]],
  ["限额按每日 00:00 UTC 重置。",["Daily quotas reset at 00:00 UTC.","일일 한도는 매일 00:00 UTC에 초기화됩니다.","日次上限は毎日 00:00 UTC にリセットされます。"]],
  ["请至少启用一项上传 API 或 WebDAV 权限。",["Enable at least one Upload API or WebDAV permission.","업로드 API 또는 WebDAV 권한 중 하나 이상을 선택하세요.","アップロード API または WebDAV 権限のいずれか1つ以上を有効にしてください。"]],
  ["（原目录已失效）",[" (deleted folder)"," (삭제된 폴더)","（削除済みフォルダー）"]],
  ["默认目录：{dir}",["Default folder: {dir}","기본 폴더: {dir}","既定フォルダー: {dir}"]],
  ["今日({date})：{count} 次 · {bytes}",["Today ({date}): {count} uploads · {bytes}","오늘({date}): {count}회 · {bytes}","本日 ({date}): {count} 回 · {bytes}"]],
  ["累计：{count} 次 · {bytes} · 最近：{last}",["Total: {count} uploads · {bytes} · Last: {last}","누적: {count}회 · {bytes} · 최근: {last}","累計: {count} 回 · {bytes} · 最終: {last}"]],
  ["尚未使用",["Never used","사용 기록 없음","未使用"]],
  ["编辑",["Edit","편집","編集"]],
  ["永久删除凭证「{name}」及其统计记录？",["Permanently delete token “{name}” and its usage history?","토큰 ‘{name}’과 사용 기록을 영구 삭제할까요?","トークン「{name}」と使用履歴を完全に削除しますか？"]],
  ["替换「{name}」的密钥？旧密钥将立即失效。",["Rotate secret for “{name}”? The current secret will stop working immediately.","‘{name}’의 키를 재발급할까요? 기존 키는 즉시 무효화됩니다.","「{name}」のキーを再発行しますか？現在のキーは即座に無効になります。"]],
  ["已作废凭证「{name}」",["Revoked token “{name}”","토큰 ‘{name}’을(를) 폐기했습니다","トークン「{name}」を無効化しました"]],
  ["已启用凭证「{name}」",["Activated token “{name}”","토큰 ‘{name}’을(를) 활성화했습니다","トークン「{name}」を有効化しました"]],
  ["已更新凭证「{name}」",["Updated token “{name}”","토큰 ‘{name}’을(를) 업데이트했습니다","トークン「{name}」を更新しました"]],
  ["提示：启用白名单后将固定拒绝空 Referer；子目录只能收缩上级白名单，不能扩大。单独启用但留空表示禁止所有外部网站嵌入。",["Note: Enabling an allowlist rejects empty Referer requests (including direct browser tabs and local Typora). Subfolders can only narrow parent rules.","안내: 허용 목록을 켜면 빈 Referer 요청(브라우저 새 탭/로컬 Typora 포함)이 거부됩니다. 하위 폴더는 상위 규칙만 축소할 수 있습니다.","注：許可リストを有効にすると空の Referer（直接アクセスやローカル Typora 等）が拒否されます。サブフォルダーは上位ルールを縮小のみ可能です。"]],
  ["保存后实际生效白名单：{list}",["Effective allowlist after save: {list}","저장 후 적용될 허용 목록: {list}","保存後の有効許可リスト: {list}"]],
  ["警告：当前输入与上级白名单无交集，保存后将禁止所有外部网站嵌入（且拒绝空 Referer）。",["Warning: No overlap with parent allowlist — saving will block all external embeds and empty Referer requests.","경고: 상위 허용 목록과 겹치는 도메인이 없어 저장 시 모든 외부 삽입 및 빈 Referer가 차단됩니다.","警告：上位許可リストと一致する項目がなく、保存するとすべての外部埋め込みと空 Referer が拒否されます。"]],
  ["例如：\nblog.example.com\n*.example.org",["e.g.\nblog.example.com\n*.example.org","예:\nblog.example.com\n*.example.org","例:\nblog.example.com\n*.example.org"]],
  ["图床配置",["Image host settings","이미지 호스팅 설정","画像ホスト設定"]],
  ["上传参数（作用于本目录上传）",["Upload options (applied to uploads here)","업로드 옵션 (현재 폴더 업로드에 적용)","アップロード設定（このフォルダーへの送信に適用）"]],
  ["搜索链接",["Search links","링크 검색","リンクを検索"]],
  ["全部状态",["All statuses","모든 상태","すべて"]],
  ["仅有效",["Active only","유효만","有効のみ"]],
  ["仅过期",["Expired only","만료만","期限切れのみ"]],
  ["仅图床",["Image hosts only","이미지 호스팅만","画像ホストのみ"]],
  ["清理已过期",["Purge expired","만료 링크 정리","期限切れを一括削除"]],
  ["已清理 {count} 条过期链接",["Purged {count} expired links","만료된 링크 {count}개를 정리했습니다","期限切れリンクを {count} 件整理しました"]],
  ["确定清理 {count} 条已过期链接？",["Revoke {count} expired links?","만료된 링크 {count}개를 정리할까요?","期限切れリンク {count} 件を無効化しますか？"]],
  ["清空选择",["Clear selection","선택 해제","選択解除"]],
  ["已选 {count} 个可复制直链的图片",["Copied direct URLs for {count} images","이미지 {count}개의 직접 링크를 복사했습니다","{count} 枚の画像の直リンクをコピーしました"]],
  ["图床与防盗链",["Image host & Referer protection","이미지 호스팅 및 도용 방지","画像ホスト・ホットリンク対策"]],
  ["在目录工具栏开启「设为图床」后可自动压缩 WebP、生成 /i/ 短链，并按子目录继承或收缩 Referer 白名单。",["Enable Image Host in a folder to compress to WebP, generate /i/ links, and configure cascading Referer allowlists.","폴더 도구 모음에서 이미지 호스팅을 켜면 WebP 압축, /i/ 링크 생성 및 하위 폴더별 Referer 허용 목록을 설정할 수 있습니다.","フォルダーで画像ホストを有効にすると WebP 自動圧縮、/i/ リンク生成、Referer 許可リストを設定できます。"]],
  ["API 凭证与 WebDAV",["API tokens & WebDAV","API 토큰 및 WebDAV","API トークン・WebDAV"]],
  ["在侧栏「凭证」创建分权密钥供 PicGo/ShareX 上传或 Rclone/播放器挂载 /dav；快捷键：/ 搜索、F2 重命名、Esc 退出批量。",["Create scoped tokens for PicGo/ShareX uploads or /dav WebDAV mounting. Shortcuts: / to search, F2 to rename, Esc to exit bulk mode.","사이드바 '토큰'에서 PicGo/ShareX 또는 /dav WebDAV용 키를 발급하세요. 단축키: / 검색, F2 이름 변경, Esc 일괄 종료.","「トークン」から PicGo/ShareX や /dav WebDAV 用の鍵を発行できます。ショートカット: / 検索、F2 名前変更、Esc 一括終了。"]],
  ["正在上传（{done}/{total}）",["Uploading ({done}/{total})","업로드 중 ({done}/{total})","アップロード中（{done}/{total}）"]],
  ["正在上传 {percent}%（总进度 {overall}%）· {name}",["Uploading {percent}% (Total {overall}%) · {name}","업로드 {percent}% (전체 {overall}%) · {name}","アップロード中 {percent}%（全体 {overall}%）· {name}"]],
  ["正在保存（总进度 {overall}%）· {name}",["Saving (Total {overall}%) · {name}","저장 중 (전체 {overall}%) · {name}","保存中（全体 {overall}%）· {name}"]],
  ["上传已取消。",["Upload cancelled.","업로드가 취소되었습니다.","アップロードをキャンセルしました。"]],
  ["正在处理…",["Processing…","처리 중…","処理中…"]],
  ["查看完整名称",["Full name","전체 이름","フルネーム"]],
  ["下载文件",["Download file","파일 다운로드","ファイルをダウンロード"]],
  ["文件地址无效。",["Invalid file address.","잘못된 파일 주소입니다.","ファイルアドレスが無効です。"]],
  ["分享链接已失效，请索取新的短链接。",["This share link has expired. Ask for a new short link.","공유 링크가 만료되었습니다. 새 링크를 요청하세요.","共有リンクが失効しました。新しいリンクを入手してください。"]],
  ["请登录云盘后重新打开该文件。",["Please sign in to the drive and reopen this file.","드라이브에 로그인한 뒤 파일을 다시 여세요.","ドライブにサインインしてからファイルを開き直してください。"]],
  ["无法打开文件，请重试。",["Could not open file. Please retry.","파일을 열 수 없습니다. 다시 시도하세요.","ファイルを開けませんでした。再試行してください。"]],
  ["此格式无法在线预览，请返回网盘下载。",["This format cannot be previewed online. Download it to open.","이 형식은 온라인 미리보기를 지원하지 않습니다. 다운로드해 여세요.","この形式はオンラインプレビューできません。ダウンロードして開いてください。"]],
  ["浏览器无法播放此文件。",["Your browser cannot play this media file.","브라우저에서 이 미디어를 재생할 수 없습니다.","お使いのブラウザーではこのメディアを再生できません。"]],
  ["无法预览此工作簿。",["Could not preview this workbook.","이 스프레드시트를 미리 볼 수 없습니다.","このワークブックをプレビューできません。"]],
  ["无法预览此文档。",["Could not preview this document.","이 문서를 미리 볼 수 없습니다.","このドキュメントをプレビューできません。"]],
  ["文件内容不是有效的 PDF，请下载后检查。",["Invalid PDF content. Download the file to inspect it.","유효한 PDF 파일이 아닙니다. 다운로드해 확인하세요.","有効な PDF ではありません。ダウンロードして確認してください。"]],
  ["此浏览器未启用 PDF 预览。",["PDF preview is disabled in this browser.","이 브라우저에서 PDF 미리보기가 비활성화되어 있습니다.","このブラウザーでは PDF プレビューが無効です。"]],
  ["最多设置 8 个标签，每个标签不超过 24 字符",["At most 8 tags, max 24 characters each.","최대 8개 태그, 각 24자 이하만 허용됩니다.","タグは最大8個、各24文字までです。"]],
  ["允许外嵌的域名格式无效，请使用 example.com 或 *.example.com",["Invalid domain pattern. Use example.com or *.example.com.","잘못된 도메인 형식입니다. example.com 또는 *.example.com을 사용하세요.","ドメイン形式が無効です。example.com または *.example.com を使用してください。"]],
  ["Referer 白名单格式无效",["Invalid Referer allowlist format.","Referer 허용 목록 형식이 올바르지 않습니다.","Referer 許可リストの形式が無効です。"]],
  ["单个目录最多设置 50 个允许域名",["At most 50 allowed domains per folder.","폴더당 최대 50개 도메인만 허용됩니다.","1フォルダーあたり最大50ドメインまで設定できます。"]],
  ["不允许外部网站或 Markdown 嵌入该链接，请直接打开网页访问",["External embedding is blocked. Open this link directly in a browser.","외부 웹사이트나 Markdown 삽입이 차단되었습니다. 브라우저에서 직접 여세요.","外部サイトや Markdown への埋め込みは禁止されています。直接開いてください。"]],
  ["登录暂不可用，请联系管理员",["Sign-in is temporarily unavailable. Contact the administrator.","로그인을 일시적으로 사용할 수 없습니다. 관리자에게 문의하세요.","現在サインインできません。管理者にお問い合わせください。"]],
  ["请输入管理员密钥",["Please enter the administrator key.","관리자 키를 입력하세요.","管理者キーを入力してください。"]],
  ["管理员密钥不正确",["Incorrect administrator key.","관리자 키가 올바르지 않습니다.","管理者キーが正しくありません。"]],
  ["请填写站点名称，上传限制须为 1–20 MiB",["Site title is required and upload limit must be 1–20 MiB.","사이트 이름을 입력하고 업로드 제한은 1–20 MiB로 설정하세요.","サイト名を入力し、アップロード上限は 1–20 MiB にしてください。"]],
  ["请求必须是有效的 JSON，且不超过 8 KiB",["Request must be valid JSON up to 8 KiB.","요청은 8 KiB 이하의 유효한 JSON이어야 합니다.","リクエストは 8 KiB 以下の有効な JSON である必要があります。"]],
  ["名称须为 1–180 字符，且不能包含路径分隔符",["Name must be 1–180 characters without path slashes.","이름은 경로 구분자 없이 1–180자여야 합니다.","名前はスラッシュを含まない 1〜180 文字である必要があります。"]],
  ["文件已移动或删除，请重新打开链接管理",["This item was moved or deleted. Refresh link management.","파일이 이동되었거나 삭제되었습니다. 링크 관리를 새로 고치세요.","項目は移動または削除されました。リンク管理を更新してください。"]],
  ["收件链接已失效",["Share link has expired.","공유 링크가 만료되었습니다.","共有リンクが失効しました。"]],
  ["目录已不存在",["Folder no longer exists.","폴더가 더 이상 존재하지 않습니다.","フォルダーが存在しません。"]],
  ["文件服务暂不可用，请联系管理员",["Storage service is unavailable. Contact the administrator.","파일 서비스를 사용할 수 없습니다. 관리자에게 문의하세요.","ファイルサービスが利用できません。管理者に連絡してください。"]],
  ["文件服务连接失败，请稍后重试",["Failed to reach storage service. Try again shortly.","파일 서비스 연결에 실패했습니다. 잠시 후 다시 시도하세요.","ファイルサービスに接続できませんでした。後で再試行してください。"]],
  ["文件操作过于频繁，请稍后重试",["Too many requests. Please try again shortly.","요청이 너무 많습니다. 잠시 후 다시 시도하세요.","リクエストが多すぎます。しばらくしてから再試行してください。"]],
  ["文件操作过于频繁，请在 {seconds} 秒后重试",["Too many requests. Try again in {seconds}s.","요청이 너무 많습니다. {seconds}초 후 다시 시도하세요.","リクエストが多すぎます。{seconds} 秒後に再試行してください。"]],
  ["文件操作失败，请稍后重试",["File operation failed. Please try again.","파일 작업에 실패했습니다. 다시 시도하세요.","ファイル操作に失敗しました。再試行してください。"]],
  ["请选择非空文件",["Please choose a non-empty file.","비어 있지 않은 파일을 선택하세요.","空でないファイルを選択してください。"]],
  ["文件保存失败，请稍后重试",["Failed to save file. Try again shortly.","파일 저장에 실패했습니다. 잠시 후 다시 시도하세요.","ファイルの保存に失敗しました。再試行してください。"]],
  ["该上传凭证今日上传额度已满或已被作废",["Token daily quota exceeded or token revoked.","토큰의 일일 한도가 초과되었거나 폐기되었습니다.","トークンの日次上限に達したか、無効化されています。"]],
  ["文件不能超过 {limit} MiB",["File cannot exceed {limit} MiB.","파일은 {limit} MiB를 초과할 수 없습니다.","ファイルは {limit} MiB を超えることはできません。"]],
  ["目标目录未开启图床权限",["Destination folder does not have image hosting enabled.","대상 폴더에 이미지 호스팅 권한이 켜져 있지 않습니다.","対象フォルダーは画像ホストが有効になっていません。"]],
  ["无法读取文件，请稍后重试",["Could not read file. Try again shortly.","파일을 읽을 수 없습니다. 잠시 후 다시 시도하세요.","ファイルを読み取れませんでした。再試行してください。"]],
  ["文件超过下载大小限制",["File exceeds the download size limit.","파일이 다운로드 크기 제한을 초과했습니다.","ファイルがダウンロードサイズ上限を超えています。"]],
  ["下载失败，请稍后重试",["Download failed. Try again shortly.","다운로드에 실패했습니다. 잠시 후 다시 시도하세요.","ダウンロードに失敗しました。再試行してください。"]],
  ["文件不存在或链接已失效",["File not found or link expired.","파일이 없거나 링크가 만료되었습니다.","ファイルが存在しないかリンクが失効しています。"]],
  ["目标目录无效",["Invalid destination folder.","대상 폴더가 올바르지 않습니다.","移動先フォルダーが無効です。"]],
  ["项目不存在",["Item not found.","항목이 존재하지 않습니다.","項目が存在しません。"]],
  ["无法移动：目标目录已不存在",["Cannot move: destination folder no longer exists.","이동 불가: 대상 폴더가 존재하지 않습니다.","移動できません：移動先フォルダーが存在しません。"]],
  ["无法移动：该目录或子目录的 Referer 白名单超出了目标上级目录的允许范围",["Cannot move: folder or subfolder Referer allowlist exceeds destination allowlist.","이동 불가: 폴더 또는 하위 폴더의 Referer 허용 목록이 대상 폴더 범위를 벗어납니다.","移動できません：Referer 許可リストが移動先フォルダーの許可範囲を超えています。"]],
  ["无法移动：项目或目标目录已不存在，或者目标目录位于该项目内",["Cannot move: item/destination missing, or destination is inside this folder.","이동 불가: 항목이나 대상이 없거나 대상이 자기 자신 안에 있습니다.","移動できません：項目または移動先が存在しないか、サブフォルダーへの移動です。"]],
  ["子目录的白名单只能收缩，不能超出上级目录白名单范围",["Subfolder allowlist can only narrow, not expand beyond parent rules.","하위 폴더 허용 목록은 상위 규칙 범위 내에서만 축소할 수 있습니다.","サブフォルダーの許可リストは上位の許可範囲内に限定する必要があります。"]],
  ["目录不存在",["Folder not found.","폴더가 존재하지 않습니다.","フォルダーが見つかりません。"]],
  ["文件不存在",["File not found.","파일이 존재하지 않습니다.","ファイルが見つかりません。"]],
  ["分享链接已失效",["Share link has expired.","공유 링크가 만료되었습니다.","共有リンクが失効しました。"]],
  ["图床目录仅限管理员上传，不开放访客上传",["Image host folders allow admin uploads only.","이미지 호스팅 폴더는 관리자만 업로드할 수 있습니다.","画像ホストフォルダーは管理者のみアップロードできます。"]],
  ["凭证名称须为 1–60 字符",["Token name must be 1–60 characters.","토큰 이름은 1–60자여야 합니다.","トークン名は 1〜60 文字である必要があります。"]],
  ["凭证权限范围无效",["Invalid token scope.","토큰 권한 범위가 올바르지 않습니다.","トークンの権限範囲が無効です。"]],
  ["WebDAV 权限配置无效",["Invalid WebDAV permission.","WebDAV 권한 설정이 올바르지 않습니다.","WebDAV 権限の設定が無効です。"]],
  ["请至少启用一项上传 API 或 WebDAV 权限",["Enable at least one Upload API or WebDAV permission.","업로드 API 또는 WebDAV 권한 중 하나 이상을 활성화하세요.","アップロード API または WebDAV 権限を少なくとも1つ有効にしてください。"]],
  ["凭证不存在",["Token not found.","토큰을 찾을 수 없습니다.","トークンが見つかりません。"]],
  ["每日上传次数上限须为 1–1000000 的整数或留空",["Daily upload count limit must be 1–1000000 or blank.","일일 업로드 횟수 제한은 1–1000000 사이의 정수이거나 비워 두어야 합니다.","1日のアップロード回数上限は 1〜1000000 の整数または空欄にしてください。"]],
  ["每日上传流量上限无效",["Invalid daily bandwidth limit.","일일 업로드 용량 제한이 올바르지 않습니다.","1日のアップロード容量上限が無効です。"]],
  ["图床凭证绑定的默认目录必须已开启图床权限",["Image-only tokens require a default folder with image hosting enabled.","이미지 전용 토큰의 기본 폴더는 이미지 호스팅이 켜져 있어야 합니다.","画像専用トークンの既定フォルダーは画像ホストが有効である必要があります。"]],
  ["目标路径最多支持 {depth} 层目录",["Subfolder path supports up to {depth} levels.","하위 폴더 경로는 최대 {depth}단계까지 지원됩니다.","サブフォルダーパスは最大 {depth} 階層まで対応しています。"]],
  ["目标目录不存在",["Destination folder does not exist.","대상 폴더가 존재하지 않습니다.","対象フォルダーが存在しません。"]],
  ["目标路径有同名目录，无法确定上传位置",["Ambiguous destination folder name.","대상 경로에 같은 이름의 폴더가 여러 개 있습니다.","対象パスに同名フォルダーが複数存在します。"]],
  ["配置保存过于频繁，请稍后重试",["Saving settings too frequently. Try again shortly.","설정을 너무 자주 저장했습니다. 잠시 후 다시 시도하세요.","設定の保存が頻繁すぎます。しばらくしてから再試行してください。"]],
  ["正在打开…",["Opening…","여는 중…","開いています…"]],
  ["共 {count} 项",["{count} items","{count}개 항목","{count} 件"]],
  ["接口不存在",["Endpoint not found.","API 엔드포인트를 찾을 수 없습니다.","API エンドポイントが見つかりません。"]],
  ["地址不存在",["Route not found.","주소를 찾을 수 없습니다.","アドレスが存在しません。"]],
  ["收起目录树",["Collapse folder tree","폴더 트리 접기","フォルダーツリーを折りたたむ"]],
  ["展开目录树",["Expand folder tree","폴더 트리 펼치기","フォルダーツリーを展開"]],
  ["不限目录",["Any folder","폴더 제한 없음","フォルダー指定なし"]],
  ["无法打开预览，请尝试下载原文件。",["Could not load preview. Download the original file instead.","미리보기를 불러올 수 없습니다. 원본 파일을 다운로드하세요.","プレビューを読み込めませんでした。元のファイルをダウンロードしてください。"]],
  ["请求超时，请重试。",["Request timed out. Try again.","요청 시간이 초과되었습니다. 다시 시도하세요.","リクエストがタイムアウトしました。再試行してください。"]],
  ["请求过于频繁，请稍后重试。",["Too many requests. Try again shortly.","요청이 너무 많습니다. 잠시 후 다시 시도하세요.","リクエストが多すぎます。しばらくしてから再試行してください。"]],
  ["添加文件、目录或便签",["Add files, folders, or notes","파일, 폴더 또는 메모 추가","ファイル・フォルダー・メモを追加"]],
  ["快速添加",["Quick add","빠른 추가","クイック追加"]],
  ["便签",["Note","메모","メモ"]],
  ["文件名",["File name","파일 이름","ファイル名"]],
  ["例如：备忘.txt",["e.g. memo.txt","예: memo.txt","例：memo.txt"]],
  ["文件名不能为空，且不能包含 / 或 \\",["File name cannot be empty or contain / or \\","파일 이름은 비워 둘 수 없으며 / 또는 \\를 포함할 수 없습니다","ファイル名は空にできず、/ や \\ を含められません"]],
  ["文本内容",["Content","내용","内容"]],
  ["输入或粘贴文字…",["Write or paste a note…","텍스트를 입력하거나 붙여넣으세요…","メモを入力または貼り付け…"]],
  ["请输入文本内容",["Please enter text content","텍스트 내용을 입력하세요","テキスト内容を入力してください"]],
  ["文本大小不能超过 {limit} MiB",["Text cannot exceed {limit} MiB","텍스트 크기는 {limit} MiB를 초과할 수 없습니다","テキストサイズは {limit} MiB を超えることはできません"]],
  ["Ctrl+Enter 保存 · {limit} MiB 内",["Ctrl+Enter to save · Max {limit} MiB","Ctrl+Enter 저장 · 최대 {limit} MiB","Ctrl+Enter で保存 · {limit} MiB まで"]],
  ["支持拖放或 Ctrl+V 粘贴上传",["Or drag & drop / Ctrl+V paste","드래그 앤 드롭 또는 Ctrl+V 붙여넣기","ドラッグ＆ドロップまたは Ctrl+V でアップロード"]],
  ["拖放或粘贴到这里，或从右上角「添加」开始。",["Drop or paste here, or use Add in the top right.","여기에 끌어 놓거나 붙여넣고, 오른쪽 위 '추가'에서 시작하세요.","ここにドロップまたは貼り付けるか、右上の「追加」から始められます。"]],
]);

function preferredLanguage() {
  try {
    const saved = localStorage.getItem("inbox-language");
    if (languages.includes(saved)) return saved;
  } catch {}
  return (navigator.languages ?? [navigator.language])
    .map(locale => locale.toLowerCase().split("-")[0])
    .find(locale => languages.includes(locale)) ?? "en";
}

const dynamicPatterns = [
  [/^文件不能超过 (\d+) MiB$/, (m) => ["文件不能超过 {limit} MiB", { limit: m[1] }]],
  [/^文件操作过于频繁，请在 (\d+) 秒后重试$/, (m) => ["文件操作过于频繁，请在 {seconds} 秒后重试", { seconds: m[1] }]],
  [/^目标路径最多支持 (\d+) 层目录$/, (m) => ["目标路径最多支持 {depth} 层目录", { depth: m[1] }]],
];

export let language = preferredLanguage();
export const translate = (source, values = {}) => {
  let key = source;
  let params = values;
  if (!messages.has(key) && typeof source === "string") {
    for (const [pattern, mapper] of dynamicPatterns) {
      const match = source.match(pattern);
      if (match) {
        [key, params] = mapper(match);
        break;
      }
    }
  }
  return (messages.get(key)?.[languages.indexOf(language) - 1] ?? key)
    .replace(/\{(\w+)\}/g, (placeholder, name) => params[name] ?? placeholder);
};

const bindings = new WeakMap();
const nodeRefs = new WeakMap();
const trackedRefs = new Set();

function trackNode(node) {
  if (!nodeRefs.has(node)) {
    const ref = new WeakRef(node);
    nodeRefs.set(node, ref);
    trackedRefs.add(ref);
  }
}

export function localizeValue(node, render, property = "textContent") {
  let properties = bindings.get(node);
  if (!properties) {
    bindings.set(node, properties = new Map());
    trackNode(node);
  }
  properties.set(property, render);
  renderProperty(node, property, render);
}

function bindStaticValue(node, render, property) {
  let properties = bindings.get(node);
  if (!properties) {
    bindings.set(node, properties = new Map());
    trackNode(node);
  }
  properties.set(property, render);
  if (language !== "zh") renderProperty(node, property, render);
}

export function clearLocalizedValue(node) {
  bindings.delete(node);
  const ref = nodeRefs.get(node);
  if (ref) {
    trackedRefs.delete(ref);
    nodeRefs.delete(node);
  }
}

function renderProperty(node, property, render) {
  const value = render();
  if (property.startsWith("@")) node.setAttribute(property.slice(1), value);
  else node[property] = value;
}

export function localizeDrive() {
  const picker = document.querySelector("[data-drive-language]");
  if (picker) picker.value = language;
  document.documentElement.lang = language === "zh" ? "zh-CN" : language;
  const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const source = node.data.trim();
    if (messages.has(source)) {
      const original = node.data;
      bindStaticValue(node, () => original.replace(source, () => translate(source)), "data");
    }
  }
  for (const element of document.querySelectorAll("[aria-label], [placeholder], [title]")) {
    for (const attribute of ["aria-label", "placeholder", "title"]) {
      const source = element.getAttribute(attribute);
      if (messages.has(source)) bindStaticValue(element, () => translate(source), "@" + attribute);
    }
  }
  function apply(next) {
    if (next === language && document.documentElement.lang === (next === "zh" ? "zh-CN" : next)) {
      if (picker) picker.value = language;
      return;
    }
    language = next;
    if (picker) picker.value = language;
    document.documentElement.lang = language === "zh" ? "zh-CN" : language;
    for (const ref of trackedRefs) {
      const node = ref.deref();
      const properties = node ? bindings.get(node) : null;
      if (!properties) {
        trackedRefs.delete(ref);
        continue;
      }
      for (const [property, render] of properties) renderProperty(node, property, render);
    }
  }
  picker?.addEventListener("change", () => {
    apply(picker.value);
    try {
      localStorage.setItem("inbox-language", picker.value);
    } catch {}
  });
  window.addEventListener("storage", event => {
    if (event.storageArea === localStorage && (event.key === "inbox-language" || event.key === null)) {
      apply(preferredLanguage());
    }
  });
}
