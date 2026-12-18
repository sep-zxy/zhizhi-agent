# 知枝 IP 在 Web 工作区的应用

## Decision

首页标题和学习数据直接排在页面背景上。各页顶栏以 32 px 圆形图标作为首页入口，首屏加载和入场动效共用这一图标。[Figma IP 规范](https://www.figma.com/design/rD3fYZVSpzQV52atQPNhky/?node-id=169-490)

助手入口和回复使用默认圆形头像。浏览器标签页使用独立的 16 px Favicon，安装图标使用 64 px App 矢量稿及由此导出的 192 px 和 512 px PNG。

## Consequences

Web 随应用发布品牌资源。更新 IP 时，从对应的 Figma 组件重新导出资源。更新 App 图标时，同步生成两个尺寸的 PNG。
