"""Exercise the actual Python node and HTTP routes using a temporary ComfyUI input directory."""
import importlib.util
import sys
import tempfile
import types
import unittest
from pathlib import Path
from aiohttp import FormData, web
from aiohttp.test_utils import TestClient, TestServer


class TestPicker(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        folder_paths = types.ModuleType('folder_paths')
        folder_paths.get_input_directory = lambda: self.temp.name
        server = types.ModuleType('server')
        server.PromptServer = types.SimpleNamespace(instance=types.SimpleNamespace(routes=web.RouteTableDef()))
        self.saved = {key: sys.modules.get(key) for key in ('folder_paths','server')}
        sys.modules['folder_paths'] = folder_paths
        sys.modules['server'] = server
        self.addCleanup(self.restore_modules)
        root = Path(__file__).resolve().parents[1]
        spec = importlib.util.spec_from_file_location('picker_under_test', root / '__init__.py', submodule_search_locations=[str(root)])
        package = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = package
        spec.loader.exec_module(package)
        self.assertEqual(package.WEB_DIRECTORY,'./web')
        self.node = package.NODE_CLASS_MAPPINGS['TxtPromptPicker']()
        self.nodes = sys.modules['picker_under_test.nodes']
        app = web.Application(client_max_size=12*1024*1024)
        app.add_routes(server.PromptServer.instance.routes)
        self.client = TestClient(TestServer(app))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)

    def restore_modules(self):
        for key, value in self.saved.items():
            if value is None: sys.modules.pop(key, None)
            else: sys.modules[key] = value
        for key in list(sys.modules):
            if key == 'picker_under_test' or key.startswith('picker_under_test.'):
                del sys.modules[key]

    async def upload(self, data, name='test.txt'):
        form = FormData()
        form.add_field('file', data, filename=name, content_type='text/plain')
        response = await self.client.post('/txt_prompt_picker/upload',data=form)
        result = await response.json()
        return response.status,result

    async def count(self, filename, mode):
        response = await self.client.get('/txt_prompt_picker/info',params={'filename':filename,'split_mode':mode})
        return response.status, await response.json()

    async def test_real_upload_500_and_absolute_indexes(self):
        data = '\n'.join(f'Prompt {i}' for i in range(1,501)).encode()
        status, result = await self.upload(data)
        self.assertEqual(status,200)
        self.assertEqual(result['line_count'],500)
        name=result['filename']
        self.assertEqual(await self.count(name,'One line'),(200,{'count':500}))
        self.assertEqual([self.node.next_prompt(name,'One line',i) for i in range(200,300)],[(f'Prompt {i}',i,500) for i in range(201,301)])
        self.assertEqual(self.node.next_prompt(name,'One line',499),('Prompt 500',500,500))
        self.assertEqual(self.node.next_prompt(name,'One line',500),('Prompt 1',1,500))

    async def test_multiline_modes_and_legacy_labels(self):
        _,result=await self.upload('a\r\nb\r\n\r\nc\r\nd'.encode())
        name=result['filename']
        self.assertEqual(await self.count(name,'Blank line'),(200,{'count':2}))
        self.assertEqual(self.node.next_prompt(name,'Пустая строка',1),('c\nd',2,2))
        _,result=await self.upload(b'a\nb\n---\nc\nd')
        self.assertEqual(await self.count(result['filename'],'Separator ---'),(200,{'count':2}))
        self.assertEqual(self.node.next_prompt(result['filename'],'Разделитель ---',1),('c\nd',2,2))

    async def test_encodings(self):
        for encoding in ['utf-8-sig','cp1251','utf-16']:
            with self.subTest(encoding=encoding):
                _,result=await self.upload('первый\nвторой'.encode(encoding),'тест.txt')
                self.assertEqual(self.node.next_prompt(result['filename'],'One line',1),('второй',2,2))

    async def test_empty_missing_wrong_format_and_size(self):
        _,result=await self.upload(b'  \n\t')
        self.assertEqual(await self.count(result['filename'],'One line'),(200,{'count':0}))
        with self.assertRaises(ValueError): self.node.next_prompt(result['filename'],'One line',0)
        self.assertEqual((await self.count('missing.txt','One line'))[0],400)
        self.assertEqual((await self.upload(b'not txt','test.png'))[0],400)
        self.assertEqual((await self.upload(b'x'*(10*1024*1024+1)))[0],413)

if __name__ == '__main__':
    unittest.main()
