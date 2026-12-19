'use strict';

const loadShared = require('./load_shared');

// 转发共享后台任务管理器，保证源码和打包目录都使用同一实现。
module.exports = loadShared('agent_jobs');
