WITH source_text AS (
    SELECT c.id,
           lower(coalesce(c.title, '')) AS title
    FROM resource_candidates c
    JOIN resource_sources s ON s.id = c.source_id AND s.kind = 'telegram'
    WHERE c.status = 'draft'
      AND c.resource_type IN ('通用资源', 'generic')
), classified AS (
    SELECT id,
           title,
           CASE
               WHEN title ~* '(小说|电子书|漫画|连载|全本|完结本|书籍|畅销书|全书|百科|词典|图鉴|手册|丛书|原书|玄学|梅花易数|小六壬|喜马拉雅|有声|epub|mobi|pdf)' THEN '小说'
               WHEN title ~* '(课程|教程|网课|培训|训练营|学习系列|学习视频|学习资料|入门课|精讲|年卡|奥数|竞赛班|全程班|考试大礼包|专项试题|考研|国考|教师资格|电商运营|新媒体运营|短视频|带货|卖货|赚钱|变现|运营|引流|实操|自动办公|副业|速成|知乎live|知识ip|项目)' THEN '课程'
               WHEN title ~* '(电影|电视剧|短剧|动漫|动画|番剧|综艺|纪录片|剧集|影视|国漫|日漫|美漫|韩漫|港剧|台剧|美剧|日剧|韩剧|恐怖片|好莱坞|长津湖|(^|[^a-z])tc([^a-z]|$)|原盘|蓝光|remux|webrip|web-dl|全集|剧场版|国英双语|更新至|年番|录像|nba|全[0-9一二三四五六七八九十]+部|[0-9一二三四五六七八九十]+部全|[0-9一二三四五六七八九十]+集|[0-9一二三四五六七八九十]+[-~至][0-9一二三四五六七八九十]+部|系列合集|作品合集|电影合集)' THEN '影视'
               WHEN title ~* '(游戏|steam|pc游戏|switch|ps4|ps5|xbox|主机游戏|手游|免安装|学习版|汉化版|rpg)' THEN '游戏'
               WHEN title ~* '(软件|工具|浏览器|下载器|生成器|插件|扩展|windows|macos|安卓|android|破解版|激活版|安装包|便携版|汉化软件)' THEN '软件'
               ELSE '通用资源'
           END AS next_type
    FROM source_text
), categorized AS (
    SELECT id,
           next_type,
           CASE
               WHEN next_type = '课程' AND title ~* '(淘宝|电商|闲鱼|直通车|无货源|带货|seo运营|爆单|卖货)' THEN '电商运营'
               WHEN next_type = '课程' AND title ~* '(抖音|短视频|直播|vlog|公众号|私域|引流|新媒体|朋友圈|粉丝|小红书|视频号)' THEN '新媒体运营'
               WHEN next_type = '课程' AND title ~* '(python|编程|开发|建站|angular|逆向|爬虫|程序|工程师)' THEN '编程开发'
               WHEN next_type = '课程' AND title ~* '(pr视频|pr基础|premiere|photoshop|剪辑|摄影|设计|ppt|排版)' THEN '设计剪辑'
               WHEN next_type = '课程' AND title ~* '(会计|考研|国考|四六级|教师资格|造价师|考试|高考|奥数|竞赛|专项试题)' THEN '考试教育'
               WHEN next_type = '课程' AND title ~* '(股票|股市|理财|金融|投资|财报)' THEN '金融投资'
               WHEN next_type = '课程' AND title ~* '(英语|日语|语言|吉他|音乐)' THEN '语言艺术'
               WHEN next_type = '课程' AND title ~* '(恋爱|心理|沟通|记忆|形象|健身|瘦身|健康|职场|面试|求职)' THEN '个人成长'
               WHEN next_type = '课程' THEN '综合课程'
               WHEN next_type = '小说' AND title ~* '(漫画|漫客)' THEN '漫画'
               WHEN next_type = '小说' AND title ~* '(有声|音频|喜马拉雅|听本书)' THEN '有声书'
               WHEN next_type = '小说' THEN '电子书'
               WHEN next_type = '影视' AND title ~* '(短剧|长篇|广告剧|[0-9一二三四五六七八九十]+集)' THEN '短剧'
               WHEN next_type = '影视' AND title ~* '(动漫|动画|番剧|国漫|日漫|美漫|韩漫|韩漫|剧场版|灌篮高手|伍六七|画江湖|疯狂原始人|多啦.?梦)' THEN '动漫'
               WHEN next_type = '影视' AND title ~* '(电视剧|剧集|网剧|韩剧|美剧|日剧|港剧|台剧|英剧|泰剧|更至|更新至|年番|第[0-9一二三四五六七八九十]+季|季全)' THEN '电视剧'
               WHEN next_type = '影视' AND title ~* '(综艺|纪录片|体育|nba|录像)' THEN '综艺纪录'
               WHEN next_type = '影视' AND title ~* '(恐怖片|惊悚|丧尸片)' THEN '恐怖片'
               WHEN next_type = '影视' THEN '电影'
               WHEN next_type IN ('游戏', 'game') AND title ~* '(switch|ps4|ps5|xbox|主机)' THEN '主机游戏'
               WHEN next_type IN ('游戏', 'game') AND title ~* '(手游|手机游戏|安卓游戏)' THEN '手游'
               WHEN next_type IN ('游戏', 'game') AND title ~* '(合集|大合集)' THEN '游戏合集'
               WHEN next_type IN ('游戏', 'game') THEN '单机游戏'
               WHEN next_type = '软件' THEN '软件工具'
               ELSE '其他资料'
           END AS next_category
    FROM classified
)
UPDATE resource_candidates c
SET resource_type = categorized.next_type,
    category = categorized.next_category,
    updated_at = NOW()
FROM categorized
WHERE c.id = categorized.id
  AND (c.resource_type IS DISTINCT FROM categorized.next_type
       OR c.category IS DISTINCT FROM categorized.next_category);
