WITH source_text AS (
    SELECT c.id,
           c.resource_type,
           c.category,
           lower(concat_ws(' ', c.title, r.body)) AS text
    FROM resource_candidates c
    JOIN resource_sources s ON s.id = c.source_id AND s.kind = 'telegram'
    LEFT JOIN resource_raw_contents r ON r.id = c.raw_content_id
    WHERE c.status = 'draft'
), classified AS (
    SELECT id,
           resource_type,
           category,
           text,
           CASE
               WHEN text ~* '(课程|教程|网课|培训|训练营|学习视频|学习资料|入门教学|实战课|速成|全通关|考研|国考|四六级|会计师|教师资格|电商运营|新媒体运营|短视频引流|精准引流|带货|闲鱼卖货|爆单|变现|引流|运营)' THEN '课程'
               WHEN text ~* '(电影|电视剧|短剧|动漫|动画|番剧|综艺|纪录片|剧集|国漫|日漫|美漫|韩漫|港剧|台剧|美剧|日剧|恐怖片|惊悚|动作片|喜剧片|爱情片|剧情片|科幻片|战争片|悬疑片|犯罪|奇幻|古装|灾难|冒险|原盘|蓝光|高清|无水印|中英?字|国语|粤语|日语|韩语|导演剪辑|hd|fhd|uhd|4k|1080p|2160p|bd|web-dl|第[0-9一二三四五六七八九十]+季)' THEN '影视'
               WHEN text ~* '(游戏|steam|pc游戏|switch|ps4|ps5|xbox|主机游戏|手游|免安装|学习版|汉化版|rpg)' THEN '游戏'
               WHEN text ~* '(小说|电子书|漫画|连载|全本|完结本|作者|epub|mobi|pdf)' THEN '小说'
               WHEN text ~* '(软件|工具|windows|macos|安卓|android|破解版|激活版|安装包|便携版|汉化软件)' THEN '软件'
               ELSE resource_type
           END AS next_type
    FROM source_text
), categorized AS (
    SELECT id,
           next_type,
           CASE
               WHEN next_type = '课程' AND text ~* '(淘宝|电商|闲鱼|直通车|无货源|带货|seo运营|爆单|卖货)' THEN '电商运营'
               WHEN next_type = '课程' AND text ~* '(抖音|短视频|直播|vlog|公众号|私域|引流|新媒体|朋友圈|粉丝)' THEN '新媒体运营'
               WHEN next_type = '课程' AND text ~* '(python|编程|开发|建站|angular|逆向|爬虫|程序)' THEN '编程开发'
               WHEN next_type = '课程' AND text ~* '(pr视频|pr基础|premiere|photoshop|剪辑|摄影|设计|ppt|排版)' THEN '设计剪辑'
               WHEN next_type = '课程' AND text ~* '(会计|考研|国考|四六级|教师资格|造价师|考试|高考)' THEN '考试教育'
               WHEN next_type = '课程' AND text ~* '(股票|股市|理财|金融|投资|财报)' THEN '金融投资'
               WHEN next_type = '课程' AND text ~* '(英语|日语|语言|吉他|音乐)' THEN '语言艺术'
               WHEN next_type = '课程' AND text ~* '(恋爱|心理|沟通|记忆|形象|健身|瘦身|健康|职场|面试|求职)' THEN '个人成长'
               WHEN next_type = '课程' THEN '综合课程'
               WHEN next_type = '影视' AND text ~* '(短剧)' THEN '短剧'
               WHEN next_type = '影视' AND text ~* '(动漫|动画|番剧|国漫|日漫|美漫|韩漫)' THEN '动漫'
               WHEN next_type = '影视' AND text ~* '(电视剧|剧集|网剧|第[0-9一二三四五六七八九十]+季)' THEN '电视剧'
               WHEN next_type = '影视' AND text ~* '(综艺|纪录片|体育)' THEN '综艺纪录'
               WHEN next_type = '影视' AND text ~* '(恐怖片|惊悚)' THEN '恐怖片'
               WHEN next_type = '影视' AND text ~* '(电影|原盘|蓝光|高清|无水印|中英?字|国语|粤语|日语|韩语|hd|fhd|uhd|4k|1080p|2160p|bd|web-dl)' THEN '电影'
               WHEN next_type = '影视' THEN '其他影视'
               WHEN next_type IN ('游戏', 'game') AND text ~* '(switch|ps4|ps5|xbox|主机)' THEN '主机游戏'
               WHEN next_type IN ('游戏', 'game') AND text ~* '(手游|手机游戏|安卓游戏)' THEN '手游'
               WHEN next_type IN ('游戏', 'game') AND text ~* '(合集|大合集)' THEN '游戏合集'
               WHEN next_type IN ('游戏', 'game') THEN '单机游戏'
               WHEN next_type = '小说' AND text ~* '(漫画|漫客)' THEN '漫画'
               WHEN next_type = '小说' AND text ~* '(有声|音频|喜马拉雅)' THEN '有声书'
               WHEN next_type = '小说' THEN '电子书'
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
