# 知枝绿色原型的桌面与移动端规范

## Decision

[绿色离线原型](../../../../Design/zhizhi-green.html) 的 21 个页面入口共用 Figma [01](https://www.figma.com/design/rD3fYZVSpzQV52atQPNhky/?node-id=19-2)、[02](https://www.figma.com/design/rD3fYZVSpzQV52atQPNhky/?node-id=20-13)、[03](https://www.figma.com/design/rD3fYZVSpzQV52atQPNhky/?node-id=28-2) 的颜色、字阶、控件和布局规则。样式表在 `:root` 集中定义共用值。间距以 4 px 为单位，图标与文字间隔 8 px，同组操作间隔 12 px，常规卡片间距 16 px。紧凑、标准和主要按钮分别高 36、40 和 48 px。

桌面左右各留 24 px，内容最大宽度为 1392 px。821～999 px 时，导航分两行，首页「我的学习」的四个入口横排在卡片上方。820 px 及以下使用单列页面和移动底栏，左右各留 16 px。底栏避开安全区域，视口因软键盘缩小时暂时收起。

知识卡详情、原文、编辑和练习页的左右边线与知识库列表、顶部导航对齐。桌面正文和侧栏间隔 24 px，侧栏占内容宽度的 30%，最窄为 272 px。

## Consequences

页面根据可用宽度重新排列。窗口缩放时，控件保持原有像素尺寸，知识地图继续独立适配画布并支持拖动、缩放与复位。知识卡和草稿使用白色阅读面，原文页保留点阵纸纹。原型保留内嵌资源、链接路由、示例数据和本地存储格式，仍可直接离线打开。
