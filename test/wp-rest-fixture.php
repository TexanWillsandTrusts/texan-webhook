<?php
$_SERVER['HTTPS']='on';
require '/wordpress/wp-load.php';
if (home_url() !== 'https://wp-fixture.invalid' || wp_get_environment_type() === 'production' && !is_file('/checks/allow-synthetic')) {
    throw new RuntimeException('This test requires the isolated Playground fixture.');
}
define('TWT_MESSENGER_ENABLED', true);
update_option('mwai_chatbots', [['botId'=>'default','mode'=>'chat','functions'=>[], 'mcpServers'=>[], 'contentAware'=>false, 'embeddingsEnvId'=>'']]);
define('TWT_MESSENGER_SERVICE_TOKEN',str_repeat('q',45));
$mwai = new class {
 public $calls=0;
 function simpleChatbotQuery($bot,$msg,$params,$onlyReply) {
  if ($bot!=='default'||$params!==[]||$onlyReply!==true) throw new Exception('scope binding');
  ++$this->calls; return 'synthetic reply';
 }
};
$checks=0;
function ck($cond,$label){ global $checks; if(!$cond) throw new Exception($label); $checks++; }
function call_bridge($route,$data,$auth) {
 $r=new WP_REST_Request('POST','/twt-messenger/v1/'.$route);
 $r->set_header('Content-Type','application/json');
 if ($auth) $r->set_header('Authorization','Bearer '.$auth);
 $r->set_body(wp_json_encode($data));
 return rest_do_request($r);
}
$token=TWT_MESSENGER_SERVICE_TOKEN;
$d=['digest'=>hash('sha256','synthetic-id'),'message'=>'fixture text'];
ck(call_bridge('draft',$d,null)->get_status()===401,'missing credential refused');
ck(call_bridge('draft',$d,'wrong')->get_status()===401,'wrong credential refused');
ck(call_bridge('draft',$d+['botId'=>'wrong'],$token)->get_status()===400,'arbitrary bot refused');
$a=call_bridge('draft',$d,$token);
ck($a->get_status()===200,'draft response');
ck($a->get_data()===['state'=>'drafted','reply'=>'synthetic reply'],'draft contract');
ck(($a->get_headers()['Cache-Control']??null)==='no-store, private','no-store');
ck(call_bridge('draft',$d,$token)->get_data()['state']==='claimed','atomic claim');
ck(call_bridge('finish',['digest'=>$d['digest'],'state'=>'sent'],$token)->get_data()['state']==='sent','settled');
ck(call_bridge('draft',$d,$token)->get_data()['state']==='sent','deduped');
ck($mwai->calls===1,'exactly one model invocation');
ck((bool)wp_next_scheduled('twt_messenger_prune'),'retention scheduled');
$columns=$wpdb->get_col('DESCRIBE '.twt_msg_table());
ck($columns===['digest','state','created_at'],'minimal durable schema');
file_put_contents('/checks/result.json',wp_json_encode(['php'=>PHP_VERSION,'wp'=>get_bloginfo('version'),'assertions'=>$checks]));
