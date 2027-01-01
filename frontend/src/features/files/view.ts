export function fileManagerPanelTemplate(): string {
  return `<section id="file-manager-panel" class="file-manager" role="tabpanel" aria-labelledby="file-manager-tab" tabindex="0" hidden>
  <aside id="file-tree" class="file-tree" aria-label="目录树" data-i18n-aria-label-zh="目录树" data-i18n-aria-label-en="Directory tree">
    <div class="file-tree-header">
      <span class="file-tree-title" data-i18n-zh="目录" data-i18n-en="Directories">目录</span>
      <button id="file-tree-collapse" class="file-tree-collapse icon-button" type="button" aria-label="折叠侧栏" data-i18n-aria-label-zh="折叠侧栏" data-i18n-aria-label-en="Collapse sidebar" title="折叠侧栏" data-i18n-title-zh="折叠侧栏" data-i18n-title-en="Collapse sidebar">&#9776;</button>
    </div>
    <div id="file-tree-scroller" class="file-tree-scroller"></div>
    <div class="file-tree-resize" aria-hidden="true"></div>
  </aside>
  <div class="file-toolbar">
    <label class="file-path-field" for="file-manager-path">
      <span class="sr-only" data-i18n-zh="当前路径" data-i18n-en="Current path">当前路径</span>
      <input id="file-manager-path" type="text" value="/" autocomplete="off" spellcheck="false" aria-label="当前路径" data-i18n-aria-label-zh="当前路径" data-i18n-aria-label-en="Current path" />
    </label>
    <label class="file-filter-field" for="file-filter">
      <span class="sr-only" data-i18n-zh="按名称筛选当前目录" data-i18n-en="Filter current folder by name">按名称筛选当前目录</span>
      <input id="file-filter" type="search" autocomplete="off" spellcheck="false" placeholder="筛选当前目录，回车递归搜索…" data-i18n-placeholder-zh="筛选当前目录，回车递归搜索…" data-i18n-placeholder-en="Filter folder, Enter to search recursively…" aria-label="按名称筛选当前目录或回车递归搜索" data-i18n-aria-label-zh="按名称筛选当前目录或回车递归搜索" data-i18n-aria-label-en="Filter current folder or press Enter to search recursively" disabled />
    </label>
    <div class="file-actions" aria-label="文件操作" data-i18n-aria-label-zh="文件操作" data-i18n-aria-label-en="File actions">
      <button id="file-back" class="file-action" type="button" disabled data-i18n-aria-label-zh="返回" data-i18n-aria-label-en="Back" aria-label="返回" title="返回" data-i18n-title-zh="返回" data-i18n-title-en="Back">&#8592;</button>
      <button id="file-up" class="file-action" type="button" disabled data-i18n-aria-label-zh="上一级" data-i18n-aria-label-en="Up one level" aria-label="上一级" title="上一级" data-i18n-title-zh="上一级" data-i18n-title-en="Up one level">&#8593;</button>
      <button id="file-home" class="file-action" type="button" disabled data-i18n-aria-label-zh="主目录" data-i18n-aria-label-en="Home" aria-label="主目录" title="主目录" data-i18n-title-zh="主目录" data-i18n-title-en="Home">&#8962;</button>
      <button id="file-refresh" class="file-action" type="button" disabled data-i18n-aria-label-zh="刷新" data-i18n-aria-label-en="Refresh" aria-label="刷新" title="刷新" data-i18n-title-zh="刷新" data-i18n-title-en="Refresh">&#8635;</button>
      <span class="file-action-separator" aria-hidden="true"></span>
      <button id="file-search" class="file-action file-action-wide" type="button" disabled data-i18n-zh="搜索" data-i18n-en="Search">搜索</button>
      <button id="file-upload" class="file-action file-action-wide" type="button" disabled data-i18n-zh="上传" data-i18n-en="Upload">上传</button>
      <button id="file-upload-folder" class="file-action file-action-wide" type="button" disabled data-i18n-zh="上传目录" data-i18n-en="Upload folder">上传目录</button>
      <button id="file-download" class="file-action file-action-wide" type="button" disabled data-i18n-zh="下载" data-i18n-en="Download">下载</button>
      <button id="file-export" class="file-action file-action-wide" type="button" disabled data-i18n-zh="后台打包" data-i18n-en="Background export">后台打包</button>
      <button id="file-edit" class="file-action file-action-wide" type="button" disabled data-i18n-zh="编辑" data-i18n-en="Edit">编辑</button>
      <button id="file-readlink" class="file-action file-action-wide" type="button" disabled data-i18n-zh="链接目标" data-i18n-en="Link target">链接目标</button>
      <button id="file-chmod" class="file-action file-action-wide" type="button" disabled data-i18n-zh="权限" data-i18n-en="Permissions">权限</button>
      <button id="file-chown" class="file-action file-action-wide" type="button" disabled data-i18n-zh="修改属主" data-i18n-en="Owner">修改属主</button>
      <button id="file-extract" class="file-action file-action-wide" type="button" disabled data-i18n-zh="解压" data-i18n-en="Extract">解压</button>
      <button id="file-mkdir" class="file-action file-action-wide" type="button" disabled data-i18n-zh="新建文件夹" data-i18n-en="New folder">新建文件夹</button>
      <button id="file-symlink" class="file-action file-action-wide" type="button" disabled data-i18n-zh="新建链接" data-i18n-en="New link">新建链接</button>
      <button id="file-rename" class="file-action file-action-wide" type="button" disabled data-i18n-zh="重命名" data-i18n-en="Rename">重命名</button>
      <button id="file-delete" class="file-action file-action-wide danger" type="button" disabled data-i18n-zh="删除" data-i18n-en="Delete">删除</button>
      <input id="file-upload-input" class="sr-only" type="file" tabindex="-1" />
      <input id="file-upload-folder-input" class="sr-only" type="file" webkitdirectory multiple tabindex="-1" />
    </div>
    <div class="file-view-controls">
      <button id="fullscreen-files" class="file-action" type="button" disabled aria-label="放大文件管理" title="放大文件管理" data-i18n-aria-label-zh="放大文件管理" data-i18n-aria-label-en="Expand file manager" data-i18n-title-zh="放大文件管理" data-i18n-title-en="Expand file manager"></button>
      <button id="exit-fullscreen-files" class="file-action" type="button" aria-label="退出全屏" title="退出全屏" data-i18n-aria-label-zh="退出全屏" data-i18n-aria-label-en="Exit fullscreen" data-i18n-title-zh="退出全屏" data-i18n-title-en="Exit fullscreen"></button>
    </div>
  </div>

  <div id="file-table-wrap" class="file-table-wrap">
    <table class="file-table" aria-describedby="file-manager-status">
      <thead>
        <tr>
          <th scope="col" class="file-sort-header" data-column="name"><button type="button" class="file-sort-button" data-sort-key="name"><span data-i18n-zh="名称" data-i18n-en="Name">名称</span></button></th>
          <th scope="col" class="file-sort-header" data-column="size"><button type="button" class="file-sort-button" data-sort-key="size"><span data-i18n-zh="大小" data-i18n-en="Size">大小</span></button></th>
          <th scope="col" class="file-sort-header" data-column="type"><button type="button" class="file-sort-button" data-sort-key="type"><span data-i18n-zh="类型" data-i18n-en="Type">类型</span></button></th>
          <th scope="col" class="file-sort-header" data-column="mtime"><button type="button" class="file-sort-button" data-sort-key="mtime"><span data-i18n-zh="修改时间" data-i18n-en="Modified">修改时间</span></button></th>
          <th scope="col" data-column="permissions" data-i18n-zh="权限" data-i18n-en="Permissions">权限</th>
          <th scope="col" data-column="owner" data-i18n-zh="用户" data-i18n-en="Owner">用户</th>
          <th scope="col" data-column="group" data-i18n-zh="组" data-i18n-en="Group">组</th>
        </tr>
      </thead>
      <tbody id="file-table-body"></tbody>
    </table>
    <div id="file-manager-loading" class="file-manager-state" role="status" hidden>
      <span class="file-spinner" aria-hidden="true"></span>
      <span data-i18n-zh="正在读取目录…" data-i18n-en="Loading directory…">正在读取目录…</span>
    </div>
    <div id="file-manager-empty" class="file-manager-state" hidden data-i18n-zh="此目录为空" data-i18n-en="This folder is empty">此目录为空</div>
    <div id="file-manager-error" class="file-manager-state error" role="alert" hidden></div>
  </div>
  <div class="file-statusbar">
    <span id="file-manager-status" role="status" aria-live="polite" data-i18n-zh="连接 SSH 后即可管理文件" data-i18n-en="Connect to SSH to manage files">连接 SSH 后即可管理文件</span>
    <div id="file-manager-progress" class="file-progress" hidden>
      <span id="file-manager-progress-label"></span>
      <progress id="file-manager-progress-bar" max="100" value="0" aria-labelledby="file-manager-progress-label"></progress>
      <button
        id="file-manager-progress-cancel"
        class="file-progress-cancel"
        type="button"
       
        data-i18n-zh="取消" data-i18n-en="Cancel"
       
        data-i18n-aria-label-zh="取消文件传输" data-i18n-aria-label-en="Cancel file transfer"
        aria-label="取消文件传输"
      >取消</button>
    </div>
    <div
      id="file-manager-download-queue"
      class="file-download-queue"
      role="list"
      aria-label="下载队列"
     
      data-i18n-aria-label-zh="下载队列" data-i18n-aria-label-en="Download queue"
      hidden
    ></div>
    <div
      id="file-manager-export-queue"
      class="file-download-queue file-export-queue"
      role="list"
      aria-label="后台导出任务"
     
      data-i18n-aria-label-zh="后台导出任务" data-i18n-aria-label-en="Background export tasks"
      hidden
    ></div>
  </div>
</section>`;
}
