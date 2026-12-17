db.getSiblingDB('aimian').createUser({
  user: 'aimian_app',
  pwd: process.env.AIMIAN_MONGO_PASSWORD,
  roles: [{role: 'readWrite', db: 'aimian'}]
});
