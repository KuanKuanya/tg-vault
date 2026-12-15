WITH source_text AS (
    SELECT c.id,
           lower(concat_ws(' ', c.title, r.body)) AS text
    FROM resource_candidates c
    JOIN resource_sources s ON s.id = c.source_id AND s.kind = 'telegram'
    LEFT JOIN resource_raw_contents r ON r.id = c.raw_content_id
    WHERE c.status = 'draft' AND c.resource_type = '通用资源'
), classified AS (
    SELECT id,
           text,
           CASE
               WHEN text ~* '(课程|教程|网课|培训|训练营|学习视频|学习资料|教学|学院|学堂|实操|攻略|玩法|副业|收益|赚钱|月入|主播|学习法|就业班|运营|引流|变现|新概念英语|英语学习|英语课程|英语教材|爬虫课|工程师|剪辑|摄影|淘宝|小红书|抖音|视频号|私域|项目|卖货|带货|[0-9]+讲全)' THEN '课程'
               WHEN text ~* '(小说|电子书|漫画|连载|全本|完结本|作者|喜马拉雅|听本书|有声|相书|书籍|论文|玄学|epub|mobi|pdf)' THEN '小说'
               WHEN text ~* '(电影|电视剧|短剧|动漫|动画|番剧|综艺|纪录片|剧集|国漫|日漫|美漫|韩漫|恐怖片|惊悚|动作|喜剧|爱情|剧情|科幻|战争|悬疑|犯罪|奇幻|古装|灾难|冒险|丧尸片|上映|原盘|蓝光|全集|剧场版|高清|无水印|中英?字|国语|粤语|日语|韩语|贺岁片|片汇总|影视|hd|fhd|uhd|4k|1080p|2160p|bd|web-dl|第[0-9一二三四五六七八九十]+季|[0-9一二三四五六七八九十]+[-~至][0-9一二三四五六七八九十]+季|全[0-9一二三四五六七八九十]+集|灌篮高手|伍六七|画江湖|疯狂原始人|多啦.?梦)' THEN '影视'
               WHEN text ~* '(游戏|steam|pc游戏|switch|ps4|ps5|xbox|主机游戏|手游|免安装|学习版|汉化版|rpg)' THEN '游戏'
               WHEN text ~* '(软件|工具|windows|macos|安卓|android|破解版|激活版|安装包|便携版|汉化软件)' THEN '软件'
               ELSE '通用资源'
           END AS next_type
    FROM source_text
), categorized AS (
    SELECT id,
           next_type,
           CASE
               WHEN next_type = '课程' AND text ~* '(淘宝|电商|闲鱼|直通车|无货源|带货|seo运营|爆单|卖货)' THEN '电商运营'
               WHEN next_type = '课程' AND text ~* '(抖音|短视频|直播|vlog|公众号|私域|引流|新媒体|朋友圈|粉丝|小红书|视频号)' THEN '新媒体运营'
               WHEN next_type = '课程' AND text ~* '(python|编程|开发|建站|angular|逆向|爬虫|程序|工程师)' THEN '编程开发'
               WHEN next_type = '课程' AND text ~* '(pr视频|pr基础|premiere|photoshop|剪辑|摄影|设计|ppt|排版)' THEN '设计剪辑'
               WHEN next_type = '课程' AND text ~* '(会计|考研|国考|四六级|教师资格|造价师|考试|高考)' THEN '考试教育'
               WHEN next_type = '课程' AND text ~* '(股票|股市|理财|金融|投资|财报)' THEN '金融投资'
               WHEN next_type = '课程' AND text ~* '(英语|日语|语言|吉他|音乐)' THEN '语言艺术'
               WHEN next_type = '课程' AND text ~* '(恋爱|心理|沟通|记忆|形象|健身|瘦身|健康|职场|面试|求职)' THEN '个人成长'
               WHEN next_type = '课程' THEN '综合课程'
               WHEN next_type = '小说' AND text ~* '(漫画|漫客)' THEN '漫画'
               WHEN next_type = '小说' AND text ~* '(有声|音频|喜马拉雅|听本书)' THEN '有声书'
               WHEN next_type = '小说' THEN '电子书'
               WHEN next_type = '影视' AND text ~* '(动漫|动画|番剧|国漫|日漫|美漫|韩漫|剧场版|灌篮高手|伍六七|画江湖|疯狂原始人|多啦.?梦)' THEN '动漫'
               WHEN next_type = '影视' AND text ~* '(电视剧|剧集|网剧|神盾局特工|大江大河|旺达幻视|王国|第[0-9一二三四五六七八九十]+季|[0-9一二三四五六七八九十]+[-~至][0-9一二三四五六七八九十]+季)' THEN '电视剧'
               WHEN next_type = '影视' AND text ~* '(综艺|纪录片|体育)' THEN '综艺纪录'
               WHEN next_type = '影视' AND text ~* '(恐怖片|惊悚|丧尸片)' THEN '恐怖片'
               WHEN next_type = '影视' THEN '电影'
               WHEN next_type IN ('游戏', 'game') AND text ~* '(switch|ps4|ps5|xbox|主机)' THEN '主机游戏'
               WHEN next_type IN ('游戏', 'game') AND text ~* '(手游|手机游戏|安卓游戏)' THEN '手游'
               WHEN next_type IN ('游戏', 'game') AND text ~* '(合集|大合集)' THEN '游戏合集'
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

UPDATE resource_candidates
SET resource_type = '游戏', category = '单机游戏', updated_at = NOW()
WHERE status = 'draft' AND resource_type = 'game';
